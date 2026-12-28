import type {
  TelegramChat,
  TelegramUpdate,
  TelegramUser,
  TelegramMessage as WireMessage,
} from "@chat-adapter/telegram";
import { applyTelegramEntities } from "@chat-adapter/telegram";
import { abortableDelay, deadlineSignal, readResponseWithin } from "@rakazo/core";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import { profileJpeg } from "../../../notifications/notification-identity.js";
import { draftPreview, readRichText, richMarkdown } from "./rich-messages.js";
import { telegramPayloads } from "./telegram-messaging.js";

export type { TelegramChat, TelegramUser };
export type TelegramMessage = WireMessage & {
  quote?: { text: string; position: number };
  chat_shared?: { request_id: number; chat_id: number };
};

/** Entity positions refer to the original UTF-16 string. Formatting a nested span
 * separately would shift the surrounding span and can cut off a link or code block. */
export function telegramText(m: TelegramMessage) {
  if (m.rich_message) return readRichText(m);
  const body = m.text ?? m.caption ?? "";
  const entities = (m.text ? m.entities : m.caption_entities) ?? [];
  if (!entities.length) return body;
  const selected: typeof entities = [];
  const rank = (type: string) =>
    type === "text_link" ? 0 : type === "code" || type === "pre" ? 1 : 2;
  for (const entry of [...entities].sort(
    (a, b) => rank(a.type) - rank(b.type) || a.offset - b.offset,
  )) {
    const { offset, length, type } = entry;
    if (
      offset < 0 ||
      length <= 0 ||
      offset + length > body.length ||
      !["text_link", "code", "pre", "bold", "italic", "strikethrough"].includes(type)
    )
      continue;
    if (
      selected.some(
        (other) => other.offset < offset + length && offset < other.offset + other.length,
      )
    )
      continue;
    if (type === "text_link") {
      const link = entry.url && URL.parse(entry.url);
      if (!link || !["http:", "https:", "mailto:"].includes(link.protocol)) continue;
      selected.push({ ...entry, url: link.href.replaceAll("(", "%28").replaceAll(")", "%29") });
    } else selected.push(entry);
  }
  return applyTelegramEntities(body, selected);
}
export type ClientUpdate = TelegramUpdate & {
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  stopped_message_generation?: {
    chat: TelegramChat;
    draft_id: number;
    from?: TelegramUser;
    user?: TelegramUser;
  };
  my_chat_member?: { chat: TelegramChat; new_chat_member?: { status: string } };
  chat_member?: { chat: TelegramChat };
};
export type TelegramButton = {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
  style?: "primary" | "success" | "danger";
};
export type TelegramKeyboard = TelegramButton[][];
type Results = {
  getMe: TelegramUser & { username: string; can_read_all_group_messages?: boolean };
  getWebhookInfo: { url: string };
  getUpdates: ClientUpdate[];
  getChat: TelegramChat & { active_usernames?: string[]; linked_chat_id?: number };
  getChatMember: { status: string; user: TelegramUser };
  getChatMemberCount: number;
  getFile: { file_path?: string; file_size?: number };
  sendMessage: TelegramMessage;
  sendRichMessage: TelegramMessage;
  sendRichMessageDraft: true;
  editMessageText: TelegramMessage;
  sendMessageDraft: true;
  editMessageReplyMarkup: true;
  sendChatAction: true;
  answerCallbackQuery: true;
  setMyCommands: true;
  deleteMyCommands: true;
  setChatMenuButton: true;
  getChatMenuButton: { type: string; text?: string; web_app?: { url: string } };
  setMyName: true;
  setMyProfilePhoto: true;
  sendPhoto: TelegramMessage;
  sendDocument: TelegramMessage;
  sendVoice: TelegramMessage;
  sendAudio: TelegramMessage;
  sendVideo: TelegramMessage;
};

type TelegramFailure =
  | "invalidToken"
  | "inUse"
  | "blocked"
  | "tooLarge"
  | "throttled"
  | "rejected"
  | "offline"
  | "unchanged"
  | "notFound";
export class TelegramRequestError extends Error {
  constructor(
    readonly kind: TelegramFailure,
    readonly retryAfter?: number,
  ) {
    super(`Telegram request failed (${kind})`);
  }
}

const base = "https://api.telegram.org";
export const telegramDownloadLimit = 20 * 1024 * 1024;
export const telegramUploadLimit = 50_000_000;

export { replyBubbles } from "./reply-bubbles.js";
export { draftPreview, embeddedMedia, richMarkdown, telegramMentions } from "./rich-messages.js";

export function canSendPlainInstead(error: unknown) {
  return (
    error instanceof TelegramRequestError &&
    (error.kind === "rejected" || error.kind === "tooLarge")
  );
}

export function telegramParts(markdown: string) {
  return splitMarkdown(markdown, { limit: 4050, sent: telegramPayloads }).map((part) => {
    try {
      const [text, plain] = telegramPayloads(part);
      if (text && plain && text.length <= 4096)
        return { text, plain, parse_mode: "MarkdownV2" as const };
    } catch {
      // Extremely deeply nested messages can exceed the Markdown parser's limits.
    }
    return { text: part, plain: part };
  });
}

function failure(status: number, description = "", wait?: number) {
  if (status === 401 || status === 404) return new TelegramRequestError("invalidToken");
  if (status === 403) return new TelegramRequestError("blocked");
  if (status === 409) return new TelegramRequestError("inUse");
  if (status === 429) return new TelegramRequestError("throttled", Math.max(1, wait ?? 1));
  if (status === 413 || description.includes("file is too big"))
    return new TelegramRequestError("tooLarge");
  if (description.includes("message is not modified")) return new TelegramRequestError("unchanged");
  if (
    description.includes("message to edit not found") ||
    description.includes("message can't be edited")
  )
    return new TelegramRequestError("notFound");
  return new TelegramRequestError(status >= 500 ? "offline" : "rejected");
}

/** Keep token-bearing URLs, provider response bodies and transport exceptions out of errors and logs. */
export class TelegramApi {
  readonly #token: string;
  readonly #unsupported = new Set<keyof Results>();
  constructor(
    token: string,
    private readonly signal?: AbortSignal,
    private readonly send: typeof fetch = globalThis.fetch,
  ) {
    if (!/^\d{4,16}:[A-Za-z0-9_-]{24,128}$/.test(token))
      throw new TelegramRequestError("invalidToken");
    this.#token = token;
  }

  async call<K extends keyof Results>(
    method: K,
    params: Record<string, unknown> | FormData = {},
    signal?: AbortSignal,
  ): Promise<Results[K]> {
    if (this.#unsupported.has(method)) throw new TelegramRequestError("rejected");
    const draft = method === "sendMessageDraft" || method === "sendRichMessageDraft";
    const multipart = params instanceof FormData;
    const deadline = method === "getUpdates" ? 45_000 : multipart ? 90_000 : 15_000;
    const stop = AbortSignal.any([
      ...(this.signal ? [this.signal] : []),
      ...(signal ? [signal] : []),
    ]);
    for (let i = 0; ; i++) {
      stop.throwIfAborted();
      try {
        const request = deadlineSignal(deadline, stop);
        const response = await this.send(`${base}/bot${this.#token}/${method}`, {
          method: "POST",
          redirect: "error",
          signal: request,
          ...(multipart
            ? { body: params }
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(params) }),
        });
        const bytes = await readResponseWithin(response, {
          signal: request,
          maxBytes: 8 * 1024 * 1024,
          tooLargeMessage: "Telegram response too large",
        });
        const data = JSON.parse(new TextDecoder().decode(bytes)) as {
          ok?: boolean;
          result: Results[K];
          description?: string;
          error_code?: number;
          parameters?: { retry_after?: number };
        };
        if (response.ok && data.ok === true && data.result != null) return data.result;
        // Older Bot API servers return 404 for unknown methods even with a valid token.
        if (
          (draft || method === "sendRichMessage") &&
          (data.error_code ?? response.status) === 404
        ) {
          this.#unsupported.add(method);
          throw new TelegramRequestError("rejected");
        }
        const error = failure(
          data.error_code ?? response.status,
          data.description,
          data.parameters?.retry_after,
        );
        if (error.kind === "throttled" && i < 2 && (error.retryAfter ?? 0) <= 15 && !draft) {
          await abortableDelay((error.retryAfter ?? 1) * 1000, stop);
          continue;
        }
        throw error;
      } catch (error) {
        stop.throwIfAborted();
        if (error instanceof TelegramRequestError) throw error;
        throw new TelegramRequestError("offline");
      }
    }
  }

  async setProfile(bot: Parameters<typeof profileJpeg>[0] & { name: string }) {
    const bytes = await profileJpeg(bot, "dark");
    const data = new FormData();
    data.set("photo", JSON.stringify({ type: "static", photo: "attach://portrait" }));
    data.set(
      "portrait",
      new Blob([Uint8Array.from(bytes)], { type: "image/jpeg" }),
      "portrait.jpg",
    );
    await this.call("setMyName", { name: Array.from(bot.name).slice(0, 64).join("") });
    await this.call("setMyProfilePhoto", data);
  }

  async draft(chatId: string, draftId: number, text: string, signal: AbortSignal) {
    const target = { chat_id: chatId, draft_id: draftId, can_stop: true, keep_on_stop: false };
    const markdown = richMarkdown(text);
    if (markdown) {
      try {
        return await this.call(
          "sendRichMessageDraft",
          { ...target, rich_message: { markdown } },
          signal,
        );
      } catch (error) {
        if (!canSendPlainInstead(error)) throw error;
      }
    }
    return this.call("sendMessageDraft", { ...target, text: draftPreview(text) }, signal);
  }

  async download(fileId: string, limit: number) {
    const file = await this.call("getFile", { file_id: fileId });
    const path = file.file_path;
    if (!path || !/^[a-zA-Z0-9_./-]+$/.test(path) || path.includes(".."))
      throw new TelegramRequestError("rejected");
    const maxBytes = Math.min(limit, telegramDownloadLimit);
    if ((file.file_size ?? 0) > maxBytes) throw new TelegramRequestError("tooLarge");
    const signal = deadlineSignal(60_000, this.signal);
    try {
      const response = await this.send(`${base}/file/bot${this.#token}/${path}`, {
        signal,
        redirect: "error",
      });
      if (!response.ok) throw failure(response.status);
      return await readResponseWithin(response, {
        maxBytes,
        signal,
        tooLargeMessage: "File too large",
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TelegramRequestError) throw error;
      throw new TelegramRequestError(
        error instanceof Error && error.name === "ResponseTooLargeError" ? "tooLarge" : "offline",
      );
    }
  }

  async upload(
    chatId: string,
    file: { name: string; mimeType: string; bytes: Uint8Array },
    options: {
      voice?: boolean;
      silent?: boolean;
      replyTo?: number;
      document?: boolean;
      caption?: string;
      keyboard?: TelegramKeyboard;
    } = {},
  ): Promise<TelegramMessage> {
    if (file.bytes.length > telegramUploadLimit) throw new TelegramRequestError("tooLarge");
    if (
      options.voice &&
      !options.document &&
      /^audio\/(?:x-)?wav(?:e)?(?:;|$)/i.test(file.mimeType)
    ) {
      const { wavVoiceNote } = await import("./voice-note.js");
      const ogg = await wavVoiceNote(file.bytes, this.signal);
      if (ogg)
        return this.upload(
          chatId,
          { name: "reply.ogg", mimeType: "audio/ogg", bytes: ogg },
          options,
        );
    }
    const method = options.document
      ? "sendDocument"
      : options.voice
        ? "sendVoice"
        : /^(image\/jpeg|image\/png)$/.test(file.mimeType) && file.bytes.length < 10_000_000
          ? "sendPhoto"
          : file.mimeType === "video/mp4"
            ? "sendVideo"
            : /^(audio\/mpeg|audio\/mp4)$/.test(file.mimeType)
              ? "sendAudio"
              : "sendDocument";
    const form = new FormData();
    form.set("chat_id", chatId);
    form.set(
      method.slice(4).toLowerCase(),
      new Blob([Uint8Array.from(file.bytes)], { type: file.mimeType }),
      file.name,
    );
    if (options.silent) form.set("disable_notification", "true");
    if (options.keyboard?.length)
      form.set("reply_markup", JSON.stringify({ inline_keyboard: options.keyboard }));
    if (options.caption) form.set("caption", options.caption);
    if (options.replyTo)
      form.set(
        "reply_parameters",
        JSON.stringify({ message_id: options.replyTo, allow_sending_without_reply: true }),
      );
    try {
      return await this.call(method, form);
    } catch (error) {
      if (
        method !== "sendDocument" &&
        error instanceof TelegramRequestError &&
        error.kind === "rejected"
      )
        return this.upload(chatId, file, { ...options, document: true });
      throw error;
    }
  }
}

export { verifyTelegramLaunch } from "./mini-app.js";
