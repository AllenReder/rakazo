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
      return t`Could not update the Telegram menu. Check the connection.`;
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
