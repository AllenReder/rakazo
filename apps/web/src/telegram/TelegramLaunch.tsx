import { Trans } from "@lingui/react/macro";
import { Button, SectionHeading } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { PageLoading } from "../components/PageLoading";
import type { TelegramChat } from "./chat-context";
import { TelegramChatContext } from "./chat-context";
import { post } from "./native";
import { telegramLaunch } from "./startup";

export default function TelegramLaunch({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [state, setState] = useState<"pending" | TelegramChat | "expired" | "offline">("pending");
  useEffect(() => {
    if (state !== "pending") return;
    let active = true;
    void telegramLaunch?.then((result) => {
      if (!active) return;
      if (result.error) {
        setState(result.error);
        return;
      }
      void navigate(result.target, { replace: true });
      setState(result.chat);
      post("web_app_setup_back_button", { is_visible: true });
    });
    return () => {
      active = false;
    };
  }, [navigate, state]);
  if (typeof state === "object")
    return <TelegramChatContext value={state}>{children}</TelegramChatContext>;
  if (state === "pending") return <PageLoading />;
  return (
    <main className="grid h-full place-items-center bg-background p-6">
      <div className="flex max-w-xs flex-col items-center gap-4 text-center">
        <img className="size-12 rounded-xl" src="/icon-192.png" alt="" />
        <SectionHeading variant="title">
          {state === "offline" ? (
            <Trans>Could not connect Telegram</Trans>
          ) : (
            <Trans>Reopen Rakazo from your paired Telegram bot</Trans>
          )}
        </SectionHeading>
        {document.documentElement.dataset.telegram ? (
          <Button onClick={() => post("web_app_close")} variant="outline">
            <Trans>Close</Trans>
          </Button>
        ) : (
          <Button onClick={() => window.location.replace("/app")} variant="outline">
            <Trans>Use regular sign-in</Trans>
          </Button>
        )}
      </div>
    </main>
  );
}
