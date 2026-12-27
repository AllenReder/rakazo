import type { TelegramMessage } from "@rakazo/adapters/telegram-client";
import {
  TelegramRequestError,
  telegramDownloadLimit,
  telegramUploadLimit,
} from "@rakazo/adapters/telegram-client";
import { ARTIFACT_NAME_MAX_LENGTH } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import { runAsTenant } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { synthesizeVoice, transcribeInboundVoice } from "../calls/voice.js";
import { openButton, showCard } from "./cards.js";
import { guardGroup } from "./groups.js";
import type { Chat } from "./session.js";
import { compact } from "./session.js";

type Download = { file_id: string; file_size?: number; file_name?: string; mime_type?: string };

export function mediaIn(message: TelegramMessage) {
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

export async function importMedia(chat: Chat, messages: TelegramMessage[], nonce: string) {
  const { actor, deps, route, rpc, signal, api } = chat;
  const limit = Math.min(
    deps.env.maxUploadSizeBytes ?? telegramDownloadLimit,
    telegramDownloadLimit,
  );
  const files = messages.flatMap((m) => mediaIn(m) ?? []);
  const voice = files.some((f) => f.voice);
  const transcripts: string[] = [];
  const ids: string[] = [];
  for (const [index, f] of files.entries()) {
    if (f.size > limit) throw new TelegramRequestError("tooLarge");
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
    options,
  );
}

export async function speak(chat: Chat, text: string, replyTo?: number) {
  const { actor, client, api, signal, deps } = chat;
  const deadline = deadlineSignal(60_000, signal);
  const voice = await runAsTenant(actor, () =>
    synthesizeVoice(deps, actor, { botId: client.botId, text, signal: deadline }),
  );
  const ext = voice.mimeType.includes("ogg")
    ? "ogg"
    : voice.mimeType.includes("mpeg")
      ? "mp3"
      : voice.mimeType.includes("mp4")
        ? "m4a"
        : "wav";
  await guardGroup(chat);
  return api.upload(
    chat.route.chatId,
    { name: `reply.${ext}`, bytes: voice.bytes, mimeType: voice.mimeType },
    { voice: true, silent: true, replyTo },
  );
}

export function fileUnavailable(chat: Chat, oversize: boolean) {
  const { t } = chat;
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
    rows: [openButton(chat, t("打开文件", "Open files"), "files")],
  });
}
