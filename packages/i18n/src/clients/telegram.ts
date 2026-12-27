import { t } from "@lingui/core/macro";
import type { TelegramClientStatus } from "@rakazo/contracts";

export function telegramIssue(issue: TelegramClientStatus["issue"] | undefined) {
  switch (issue) {
    case "invalidToken":
      return t`Token expired. Replace it with a new token from BotFather.`;
    case "offline":
      return t`Telegram is unreachable. Reconnecting…`;
    case "inUse":
      return t`Another service is receiving this bot’s messages.`;
    case "blocked":
      return t`Unblock the bot in Telegram, then check the connection.`;
    case "moved":
      return t`The chat changed. Pair this bot again.`;
    case "menu":
      return t`The Telegram menu hasn’t synced yet. Send /menu in the private chat.`;
    default:
      return null;
  }
}

export function telegramOptions() {
  return {
    language: [
      { value: "zh", label: t`Chinese` },
      { value: "en", label: t`English` },
    ] as const,
    voice: [
      { value: "off", label: t`On request` },
      { value: "voice", label: t`After voice messages` },
      { value: "always", label: t`Always` },
    ] as const,
  };
}

export function telegramConfirmation(
  action: { kind: "profile" | "disconnect" | "rePair" } | { kind: "unlinkGroup"; name: string },
) {
  if (action.kind === "profile")
    return {
      title: t`Update the public Telegram name and photo?`,
      description: t`Anyone who finds the Telegram bot can see its name and photo.`,
      confirmLabel: t`Update`,
    };
  if (action.kind === "rePair")
    return {
      title: t`Pair Telegram again?`,
      description: t`This ends the current Mini App sign-in and unlinks groups. The bot token and chat history will stay.`,
      confirmLabel: t`Pair again`,
    };
  return {
    title: action.kind === "unlinkGroup" ? t`Unlink ${action.name}?` : t`Disconnect Telegram?`,
    description: t`New messages will stop syncing. Existing chats will stay.`,
    confirmLabel: action.kind === "unlinkGroup" ? t`Unlink` : t`Disconnect`,
  };
}
