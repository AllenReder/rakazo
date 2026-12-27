import { createRouterClient } from "@orpc/server";
import type { TelegramApi, TelegramMessage } from "@rakazo/adapters/telegram-client";
import type { Actor } from "@rakazo/contracts";
import { IsolationError, runAsSystem, runAsTenant } from "@rakazo/db";
import type { createRouter, RouterDeps } from "../router.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import type { Connection, Route } from "./connections.js";

export type Server = { deps: RouterDeps; router: ReturnType<typeof createRouter> };
export type Receiver = Server & { client: Connection; api: TelegramApi; signal: AbortSignal };
export type Chat = Awaited<ReturnType<typeof openChat>>;

export function label(client: Pick<Connection, "language">, zh: string, en: string) {
  return client.language === "en" ? en : zh;
}

export function compact(value: string, max: number) {
  if (value.length <= max) return value;
  return `${value
    .slice(0, max - 1)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd()}…`;
}

export function isPrivateOwner(client: Connection, message: TelegramMessage) {
  return Boolean(
    client.ownerId && message.chat.type === "private" && String(message.chat.id) === client.ownerId,
  );
}

export async function authorizedActor({ deps, client, signal }: Receiver): Promise<Actor> {
  signal.throwIfAborted();
  const record = await deps.prisma.telegramClient.findUnique({
    where: {
      id: client.id,
      userId: client.userId,
      ownerId: client.ownerId,
      user: { deactivatedAt: null, accountTeardownStarted: false },
      bot: {
        userId: client.userId,
        archivedAt: null,
        space: {
          deletingAt: null,
          pausedAt: null,
          memberships: { some: { userId: client.userId } },
        },
      },
    },
    select: { user: { select: { email: true } }, bot: { select: { spaceId: true } } },
  });
  if (!record || !client.ownerId) throw new IsolationError();
  return {
    spaceId: record.bot.spaceId,
    userId: client.userId,
    email: record.user.email,
    isDeploymentOwner: false,
  };
}

export async function openChat(receiver: Receiver, route: Route) {
  const { client, api, deps, signal } = receiver;
  if (
    route.paused ||
    !route.clientIds.includes(client.id) ||
    (!route.groupId && route.chatId !== client.ownerId)
  )
    throw new IsolationError();
  const actor = await authorizedActor(receiver);
  const target = route.groupId ? { groupId: route.groupId } : { botId: client.botId };
  const accessible = async () => {
    const current = await resolveThreadTarget(deps.prisma, actor, target);
    if (current.threadId !== route.threadId) throw new IsolationError();
  };
  await runAsTenant(actor, accessible);
  const stillAuthorized = () =>
    runAsSystem("recheck the Telegram pairing during a tenant stream", async () => {
      if (signal.aborted) return false;
      try {
        await authorizedActor(receiver);
        await runAsTenant(actor, accessible);
        return Boolean(
          await deps.prisma.telegramRoute.findUnique({
            where: { id: route.id, paused: false },
            select: { id: true },
          }),
        );
      } catch (error) {
        if (error instanceof IsolationError) return false;
        throw error;
      }
    });
  const rpc = createRouterClient(receiver.router, { context: { actor, signal, stillAuthorized } });
  const t = (zh: string, en: string) => label(client, zh, en);
  return {
    actor,
    client,
    api,
    route,
    target,
    deps,
    signal,
    rpc,
    t,
    receiver,
    stillAuthorized,
    quiet: false,
  };
}
