import type { RpcInput, RpcOutput, TelegramClientStatus } from "@rakazo/contracts";
import { useState } from "react";

export type TelegramChange = RpcInput<"telegramClient/update">["action"];
type Preferences = Extract<TelegramChange, { kind: "preferences" }>;
export type ConnectionPrompt =
  | { kind: "profile" }
  | { kind: "disconnect" }
  | { kind: "unlinkGroup"; groupId: string; name: string };

/** A one-time pairing URL lives only while the settings screen for that connection is open. */
export function useTelegramSetup(
  botId: string,
  client: TelegramClientStatus | null | undefined,
  locale: string,
) {
  const [token, setToken] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [invitation, setInvitation] = useState<{ id: string; link: string } | null>(null);
  const [confirm, setConfirm] = useState<ConnectionPrompt | null>(null);
  const connected = Boolean(client?.ownerName);
  const link =
    client &&
    client.id === invitation?.id &&
    !connected &&
    client.expiresAt &&
    Date.parse(client.expiresAt) > Date.now()
      ? invitation.link
      : null;
  function reset() {
    setToken("");
    setReplacing(false);
    setInvitation(null);
    setConfirm(null);
  }
  function created({ link, client }: RpcOutput<"telegramClient/connect">) {
    reset();
    setInvitation({ id: client.id, link });
  }
  function preferences(patch: Partial<Omit<Preferences, "kind">>): Preferences {
    return {
      kind: "preferences",
      detailed: client?.detailed ?? true,
      voice: client?.voice ?? "off",
      muted: client?.muted ?? false,
      language: client?.language ?? "zh",
      ...patch,
    };
  }
  const connect: RpcInput<"telegramClient/connect"> = {
    botId,
    token: token.trim() || undefined,
    replaceId: client?.id,
    language: client?.language ?? (locale.startsWith("zh") ? "zh" : "en"),
  };
  return {
    token,
    setToken,
    replacing,
    setReplacing,
    link,
    connect,
    connected,
    confirm,
    setConfirm,
    preferences,
    created,
    reset,
  };
}
