import { primeInitialBootstrap } from "../lib/bootstrap";
import { selectSpace } from "../lib/query/rpc";
import { telegramDestination } from "./navigation";

export async function exchange(url: URL) {
  const initData = new URLSearchParams(url.hash.slice(1)).get("tgWebAppData");
  const clientId = url.searchParams.get("client");
  if (!clientId || !initData) return { error: "expired" as const };
  const response = await fetch("/api/auth/telegram/launch", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientId, initData }),
  });
  if (!response.ok)
    return response.status >= 500 ? { error: "offline" as const } : { error: "expired" as const };
  const result = await response.json();
  if (typeof result.botId !== "string" || typeof result.spaceId !== "string")
    throw new Error("Invalid Telegram destination");
  selectSpace(result.spaceId);
  const target = telegramDestination(result.botId, url.searchParams.get("open"));
  primeInitialBootstrap(target);
  return { target, chat: { clientId, botId: result.botId } };
}
