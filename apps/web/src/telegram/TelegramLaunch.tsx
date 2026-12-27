import { Trans } from "@lingui/react/macro";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { PageLoading } from "../components/PageLoading";
import { selectSpace } from "../lib/query/rpc";
import { post } from "./native";
import { telegramDestination } from "./navigation";
import { takeTelegramLaunch } from "./startup";

let pending: Promise<string> | undefined;

async function exchange() {
  const url = takeTelegramLaunch();
  if (!url) throw new Error("Missing Telegram launch");
  const initData = new URLSearchParams(url.hash.slice(1)).get("tgWebAppData");
  const clientId = url.searchParams.get("client");
  if (!clientId || !initData) throw new Error("Missing Telegram launch");
  const response = await fetch("/api/auth/telegram/launch", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientId, initData }),
  });
  if (!response.ok) throw new Error("Telegram launch expired");
  const result = await response.json();
  if (typeof result.botId !== "string" || typeof result.spaceId !== "string")
    throw new Error("Invalid Telegram destination");
  selectSpace(result.spaceId);
  return telegramDestination(result.botId, url.searchParams.get("open"));
}

export default function TelegramLaunch() {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    pending ??= exchange();
    void pending.then(
      (target) => {
        if (active) window.location.replace(target);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  if (!failed) return <PageLoading />;
  return (
    <main className="grid h-full place-items-center bg-background p-6">
      <div className="flex max-w-xs flex-col items-center gap-4 text-center">
        <img className="size-12 rounded-xl" src="/icon-192.png" alt="" />
        <SectionHeading variant="title">
          <Trans>Reopen Rakazo from your paired Telegram bot</Trans>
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
