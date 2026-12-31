import { MAX_SPEAK_CHARS } from "@rakazo/adapters";
import type { TelegramMessage } from "@rakazo/adapters/telegram-client";
import {
  embeddedMedia,
  TelegramRequestError,
  telegramDownloadLimit,
  telegramUploadLimit,
} from "@rakazo/adapters/telegram-client";
import { ARTIFACT_NAME_MAX_LENGTH, LEGACY_RPC_ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { deadlineSignal, toUtterances } from "@rakazo/core";
import { runAsTenant } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { synthesizeVoice, transcribeInboundVoice } from "../calls/voice.js";
import { button, keyboard, openButton, showCard } from "./cards.js";
import { digest } from "./connections.js";
import { guardGroup } from "./groups.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

type Download = { file_id: string; file_size?: number; file_name?: string; mime_type?: string };

function singleFile(message: Partial<TelegramMessage>) {
  const file = (part: Download, name: string, mimeType: string, voice = false) => ({
    id: part.file_id,
    size: part.file_size ?? 0,
    voice,
    name: compact(
      (part.file_name || name).replace(/[\\/\p{Cc}]/gu, "_").trim() || name,
      ARTIFACT_NAME_MAX_LENGTH,
    ),
    mimeType: part.mime_type || mimeType,
  });
  const photo = message.photo?.at(-1);
  if (photo) return file(photo, "photo.jpg", "image/jpeg");
  if (message.document) return file(message.document, "attachment", "application/octet-stream");
  if (message.voice) return file(message.voice, "voice.ogg", "audio/ogg", true);
  if (message.audio) return file(message.audio, "audio.mp3", "audio/mpeg");
  if (message.video) return file(message.video, "video.mp4", "video/mp4");
  if (message.video_note) return file(message.video_note, "video-note.mp4", "video/mp4");
  if (message.animation) return file(message.animation, "animation.mp4", "video/mp4");
  if (message.sticker) {
    if (message.sticker.is_animated) return undefined;
    return message.sticker.is_video
      ? file(message.sticker, "sticker.webm", "video/webm")
      : file(message.sticker, "sticker.webp", "image/webp");
  }
  return undefined;
}

export function mediaIn(message: TelegramMessage) {
  const parts = message.rich_message ? embeddedMedia(message.rich_message.blocks) : [message];
  return parts.flatMap((part) => singleFile(part) ?? []);
}

export async function importMedia(chat: Chat, files: ReturnType<typeof mediaIn>, nonce: string) {
  const { actor, deps, route, rpc, signal, api } = chat;
  const limit = Math.min(
    deps.env.maxUploadSizeBytes ?? telegramDownloadLimit,
    telegramDownloadLimit,
  );
  const voice = files.some((f) => f.voice);
  if (files.some((f) => f.size > limit)) throw new TelegramRequestError("tooLarge");
  const transcripts: string[] = [];
  const ids: string[] = [];
  for (const [index, f] of files.entries()) {
    const bytes = await api.download(f.id, limit);
    if (f.voice) {
      const text = await bestEffort(
        "transcribe Telegram voice message",
        runAsTenant(actor, () =>
          transcribeInboundVoice(deps, actor, { audio: bytes, mimeType: f.mimeType, signal }),
        ),
      );
      if (text) {
        transcripts.push(text);
        continue;
      }
    }
    if (bytes.byteLength > LEGACY_RPC_ATTACHMENT_MAX_BYTES)
      throw new TelegramRequestError("tooLarge");
    const artifact = await rpc.artifacts.create({
      ...chat.target,
      expectedThreadId: route.threadId,
      name: f.name,
      mimeType: f.mimeType,
      contentBase64: Buffer.from(bytes).toString("base64"),
      clientNonce: `${nonce}-file-${index}`,
    });
    ids.push(artifact.id);
  }
  return { ids, transcripts, voice };
}

export async function sendFile(
  chat: Chat,
  artifactId: string,
  options: { silent?: boolean; replyTo?: number; size?: number } = {},
) {
  if ((options.size ?? 0) > telegramUploadLimit) throw new TelegramRequestError("tooLarge");
  const file = await chat.rpc.artifacts.get({ ...chat.target, artifactId });
  await guardGroup(chat);
  return chat.api.upload(
    chat.route.chatId,
    { name: file.name, mimeType: file.mimeType, bytes: Buffer.from(file.contentBase64, "base64") },
    { ...options, silent: options.silent || chat.client.muted || chat.quiet },
  );
}

export async function speak(
  chat: Chat,
  id: string,
  text: string,
  replyTo?: number,
  page = 0,
  version?: string,
) {
  const { actor, client, api, signal, deps, route, t } = chat;
  const parts = toUtterances(text, { minChars: MAX_SPEAK_CHARS, maxChars: MAX_SPEAK_CHARS });
  const part = parts[page];
  if (!part || (version && version !== digest(text))) throw new TelegramRequestError("rejected");
  void bestEffort(
    "Telegram voice status",
    api.call("sendChatAction", { chat_id: route.chatId, action: "record_voice" }),
  );
  const deadline = deadlineSignal(60_000, signal);
  const voice = await runAsTenant(actor, () =>
    synthesizeVoice(deps, actor, { botId: client.botId, text: part, signal: deadline }),
  );
  const ext = voice.mimeType.includes("ogg")
    ? "ogg"
    : voice.mimeType.includes("mpeg")
      ? "mp3"
      : voice.mimeType.includes("mp4")
        ? "m4a"
        : "wav";
  const next =
    parts.length > page + 1
      ? await keyboard(chat.receiver, route.chatId, route.id, [
          [
            button(
              t(`继续朗读 · ${page + 2}/${parts.length}`, `Listen · ${page + 2}/${parts.length}`),
              "listen",
              { id, page: page + 1, value: digest(text) },
            ),
          ],
        ])
      : undefined;
  await guardGroup(chat);
  return api.upload(
    chat.route.chatId,
    { name: `reply.${ext}`, bytes: voice.bytes, mimeType: voice.mimeType },
    { voice: true, silent: true, replyTo, keyboard: next },
  );
}

export function fileUnavailable(
  chat: Chat,
  oversize: boolean,
  incoming = false,
  artifactId?: string,
) {
  const { t } = chat;
  if (incoming)
    return showCard(chat, {
      text: t(
        "文件超过 Telegram 的接收限制。请在 Rakazo 会话里直接添加附件。",
        "This file exceeds the Telegram download limit. Attach it directly to the Rakazo chat.",
      ),
      rows: [openButton(chat, t("打开会话", "Open chat"))],
    });
  return showCard(chat, {
    text: oversize
      ? t(
          "文件超过传输限制，请在应用内打开。",
          "This file exceeds the transfer limit. Open it in the app.",
        )
      : t(
          "文件暂时无法传输，可以在文件库重试。",
          "Couldn’t transfer the file. Try again in Files.",
        ),
    rows: [
      openButton(
        chat,
        t("打开文件", "Open files"),
        artifactId ? `artifact:${artifactId}` : "files",
      ),
    ],
  });
}
