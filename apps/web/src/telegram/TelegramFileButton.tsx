import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Spinner } from "@rakazo/ui-web";
import { Check, Send } from "lucide-react";
import { useState } from "react";
import { useSave } from "../lib/query/query";
import type { TelegramChat } from "./chat-context";

export function TelegramFileButton({
  chat,
  artifactId,
}: {
  chat: TelegramChat;
  artifactId: string;
}) {
  const { t } = useLingui();
  const [sent, setSent] = useState(false);
  const transfer = useSave({
    save: (clientNonce: string, rpc) =>
      rpc.telegramClient.update({ ...chat, action: { kind: "sendFile", artifactId, clientNonce } }),
    onSaved: () => setSent(true),
    failed: t`Could not send`,
  });
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={sent || transfer.pending}
      onClick={() => void transfer.run(crypto.randomUUID())}
      className="ms-auto shrink-0"
      aria-live="polite"
    >
      {transfer.pending ? <Spinner /> : sent ? <Check /> : <Send />}
      {sent ? (
        <Trans>Sent</Trans>
      ) : (
        <>
          <Trans>Share to</Trans> Telegram
        </>
      )}
    </Button>
  );
}
