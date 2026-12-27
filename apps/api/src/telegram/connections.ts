import { createHash, randomBytes } from "node:crypto";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { advisoryLock, deploymentMessagingRowId, notificationIdentity } from "@rakazo/adapters";
import type { TelegramApi } from "@rakazo/adapters/telegram-client";
import type { Actor, RpcInput, TelegramClientStatus } from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  accountPreferencesChangesScope,
  createRowId,
  IsolationError,
  isUniqueViolation,
  runAsSystem,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import type { RouterContext } from "../routes/context.js";
import { resolveThreadTarget, threadHead } from "../threads/thread-target.js";
import { resetPrivateMenu, setPrivateMenu } from "./bot-menu.js";

export type Connection = Prisma.TelegramClientGetPayload<object>;
export type Route = Prisma.TelegramRouteGetPayload<object>;
export const CLIENT_CHANGES = "telegram-client:connections";
const pairLifetime = 5 * 60_000;
const noRequest = { pairDigest: null, pairExpiresAt: null, candidateId: null, candidateName: null };
const inUse = () =>
  new ClientError(
    "CONFLICT",
    "This bot already receives messages elsewhere. Use a different Telegram bot.",
  );
const stale = () =>
  new ClientError("CONFLICT", "This connection changed. Open Telegram settings again.");

export function digest(text: string) {
  return createHash("sha256").update(text).digest("base64url");
}

export function confirmationCode(pairDigest: string, ownerId: string) {
  return createHash("sha256")
    .update(`${pairDigest}:${ownerId}`)
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
}

export async function settingsChanged(deps: RouterDeps, userId: string, restart = false) {
  await Promise.all([
    deps.events.publishSpaceChange?.(accountPreferencesChangesScope(userId), "preferences"),
    ...(restart ? [deps.realtime?.publish(CLIENT_CHANGES, "")] : []),
  ]);
}

export async function clientApi(deps: RouterDeps, client: Connection, signal?: AbortSignal) {
  const token = await deps.secrets.load(client.ciphertext, client.id);
  const { TelegramApi } = await import("@rakazo/adapters/telegram-client");
  return new TelegramApi(token, signal, deps.telegramFetch);
}

async function inspectToken(deps: RouterDeps, token: string, signal?: AbortSignal) {
  const { TelegramApi, TelegramRequestError } = await import("@rakazo/adapters/telegram-client");
  try {
    const api = new TelegramApi(token, signal, deps.telegramFetch);
    const bot = await api.call("getMe");
    if (!bot.is_bot || !bot.username || !Number.isSafeInteger(bot.id))
      throw new TelegramRequestError("invalidToken");
    const id = String(bot.id);
    const existing = await deps.deploymentMessagingSettings?.load("telegram");
    const managed =
      existing?.state === "enabled" && "botToken" in existing.config
        ? String(existing.config.botToken).split(":")[0]
        : null;
    if (
      managed === id ||
      deps.env.telegramMessagingIds?.includes(id) ||
      (await api.call("getWebhookInfo")).url
    )
      throw inUse();
    return {
      identity: { telegramBotId: id, username: bot.username },
      deployment: existing && existing.state !== "absent" ? existing.ciphertext : undefined,
    };
  } catch (error) {
    if (error instanceof TelegramRequestError)
      throw new ClientError(
        "BAD_REQUEST",
        error.kind === "invalidToken"
          ? "Telegram rejected this token. Check it in BotFather."
          : "Cannot reach Telegram. Try again.",
      );
    throw error;
  }
}

async function status(
  { prisma, env }: RouterDeps,
  client: Connection,
): Promise<TelegramClientStatus> {
  const routes = await prisma.telegramRoute.findMany({
    where: { clientIds: { has: client.id }, groupId: { not: null } },
    select: {
      groupId: true,
      paused: true,
      thread: { select: { group: { select: { name: true } } } },
    },
  });
  const {
    id,
    username,
    ownerName,
    muted,
    detailed,
    language,
    voice,
    ownerId,
    pairDigest,
    candidateName,
    candidateId,
    pairExpiresAt,
    lastError,
  } = client;
  return {
    id,
    username,
    muted,
    detailed,
    language: language === "en" ? "en" : "zh",
    voice: voice === "always" || voice === "voice" ? voice : "off",
    ownerName: ownerId ? (ownerName ?? "Telegram") : null,
    expiresAt: pairExpiresAt?.toISOString() ?? null,
    candidate:
      candidateId &&
      candidateName &&
      pairDigest &&
      pairExpiresAt &&
      pairExpiresAt.getTime() > Date.now()
        ? { name: candidateName, code: confirmationCode(pairDigest, candidateId) }
        : null,
    issue: env.telegramMessagingIds?.includes(client.telegramBotId)
      ? "inUse"
      : (lastError as TelegramClientStatus["issue"]),
    groups: routes.flatMap((r) =>
      r.groupId && r.thread.group
        ? [{ id: r.groupId, name: r.thread.group.name, paused: r.paused }]
        : [],
    ),
  };
}

async function ownedBot(prisma: PrismaClient, actor: Actor, botId: string) {
  const bot = await prisma.bot.findFirst({
    where: { id: botId, userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true, name: true, color: true, avatarSet: true },
  });
  if (!bot) throw new IsolationError();
  return bot;
}

async function removeClient(tx: Prisma.TransactionClient, client: Connection) {
  await tx.telegramRoute.deleteMany({ where: { clientIds: { has: client.id } } });
  await tx.telegramClient.delete({ where: { id: client.id } });
}

async function clearMenu(deps: RouterDeps, client: Connection) {
  if (!client.ownerId || deps.env.telegramMessagingIds?.includes(client.telegramBotId)) return;
  // A revoked token or an unavailable bot must not prevent local revocation.
  const chatId = client.ownerId;
  await bestEffort(
    "remove disconnected Telegram menu",
    (async () => {
      const api = await clientApi(deps, client, deadlineSignal(4000));
      await resetPrivateMenu(api, chatId);
    })(),
  );
}

async function connect(
  deps: RouterDeps,
  actor: Actor,
  input: RpcInput<"telegramClient/connect">,
  signal?: AbortSignal,
) {
  const { prisma } = deps;
  const { botId, replaceId } = input;
  const previous = await prisma.telegramClient.findUnique({ where: { botId } });
  if (previous?.id !== replaceId || (previous && previous.userId !== actor.userId)) throw stale();
  let token = input.token;
  if (input.rePair) {
    if (token || !previous?.ownerId) throw stale();
    token = await deps.secrets.load(previous.ciphertext, previous.id);
  }
  const code = randomBytes(24).toString("base64url");
  const pair = {
    ...noRequest,
    pairDigest: digest(code),
    pairExpiresAt: new Date(Date.now() + pairLifetime),
  };
  if (!token) {
    if (!previous || previous.ownerId) throw stale();
    if (deps.env.telegramMessagingIds?.includes(previous.telegramBotId)) throw inUse();
    const client = await prisma.telegramClient.update({
      where: { id: previous.id, ownerId: null },
      data: pair,
    });
    await settingsChanged(deps, actor.userId);
    return {
      client: await status(deps, client),
      link: `https://t.me/${client.username}?start=${code}`,
    };
  }
  const { identity, deployment } = await inspectToken(deps, token, signal);
  const id = createRowId();
  const record = await deps.secrets.put(
    token,
    createAdapterContext(actor, botId, "connect-telegram-client"),
    { ephemeral: true, recordId: id },
  );
  try {
    const client = await withTransactionRetry(() =>
      prisma.$transaction(
        async (tx) => {
          await advisoryLock(tx, "telegram-client-bot", botId);
          // The deployment save reads our identity in its serializable transaction too.
          const configured = await tx.integrationProviderConfig.findUnique({
            where: { id: deploymentMessagingRowId("telegram") },
            select: { ciphertext: true },
          });
          if (configured?.ciphertext !== deployment) throw stale();
          const current = await tx.telegramClient.findUnique({ where: { botId } });
          if (current?.id !== replaceId) throw stale();
          if (current) await removeClient(tx, current);
          return tx.telegramClient.create({
            data: {
              id,
              userId: actor.userId,
              botId,
              ...identity,
              ciphertext: record.ciphertext,
              ...pair,
              offset: current?.telegramBotId === identity.telegramBotId ? current.offset : 0,
              language: input.language ?? current?.language ?? "zh",
              voice: current?.voice,
              muted: current?.muted,
              detailed: current?.detailed,
            },
          });
        },
        { isolationLevel: "Serializable" },
      ),
    );
    await settingsChanged(deps, actor.userId, true);
    if (previous) await clearMenu(deps, previous);
    return {
      client: await status(deps, client),
      link: `https://t.me/${client.username}?start=${code}`,
    };
  } catch (error) {
    if (isUniqueViolation(error))
      throw new ClientError("CONFLICT", "This Telegram bot is already connected.");
    throw error;
  }
}

async function approve(
  deps: RouterDeps,
  client: Connection,
  head: { threadId: string; cursor: number },
  code: string,
) {
  const { candidateId, candidateName, pairDigest, userId } = client;
  if (!candidateId || !pairDigest || confirmationCode(pairDigest, candidateId) !== code)
    throw stale();
  return deps.prisma.$transaction(async (tx) => {
    await advisoryLock(tx, "telegram-client-account", userId);
    const other = await tx.telegramClient.findFirst({ where: { userId, ownerId: { not: null } } });
    if (other && other.ownerId !== candidateId)
      throw new ClientError("CONFLICT", "Use the same Telegram account as your other bots.");
    const claimed = await tx.telegramClient.updateMany({
      where: {
        id: client.id,
        ownerId: null,
        candidateId,
        pairDigest,
        pairExpiresAt: { gt: new Date() },
      },
      data: { ...noRequest, ownerId: candidateId, ownerName: candidateName, lastError: null },
    });
    if (!claimed.count) throw stale();
    await tx.telegramRoute.create({
      data: { clientId: client.id, clientIds: [client.id], chatId: candidateId, ...head },
    });
    return tx.telegramClient.findUniqueOrThrow({ where: { id: client.id } });
  });
}

async function syncProfile(api: TelegramApi, bot: Awaited<ReturnType<typeof ownedBot>>) {
  const { avatar } = await notificationIdentity(bot, "dark");
  await api.call("setMyName", { name: Array.from(bot.name).slice(0, 64).join("") });
  if (avatar) {
    const data = new FormData();
    data.set("photo", JSON.stringify({ type: "static", photo: "attach://portrait" }));
    data.set(
      "portrait",
      new Blob([Uint8Array.from(Buffer.from(avatar, "base64"))]),
      "portrait.jpg",
    );
    await api.call("setMyProfilePhoto", data);
  }
}

export function telegramClientRoutes({ deps, authed }: RouterContext) {
  const { prisma } = deps;
  return {
    telegramClient: {
      get: authed.telegramClient.get.handler(async ({ context: { actor }, input: { botId } }) => {
        await ownedBot(prisma, actor, botId);
        return runAsSystem("read a bot owner's personal Telegram settings", async () => {
          const client = await prisma.telegramClient.findUnique({
            where: { botId, userId: actor.userId },
          });
          return client ? status(deps, client) : null;
        });
      }),
      connect: authed.telegramClient.connect.handler(
        async ({ context: { actor }, input, signal }) => {
          await ownedBot(prisma, actor, input.botId);
          return runAsSystem("connect the owner's Telegram bot", () =>
            connect(deps, actor, input, signal),
          );
        },
      ),
      update: authed.telegramClient.update.handler(
        async ({ context: { actor }, input: { botId, clientId, action }, signal }) => {
          const bot = await ownedBot(prisma, actor, botId);
          const head =
            action.kind === "approve"
              ? await threadHead(prisma, await resolveThreadTarget(prisma, actor, { botId }))
              : undefined;
          return runAsSystem("manage one owned Telegram client", async () => {
            const client = await prisma.telegramClient.findUnique({
              where: { id: clientId, userId: actor.userId, botId },
            });
            if (!client) throw stale();
            if (action.kind === "disconnect") {
              await prisma.$transaction((tx) => removeClient(tx, client));
              await settingsChanged(deps, actor.userId, true);
              await clearMenu(deps, client);
              return null;
            }
            if (deps.env.telegramMessagingIds?.includes(client.telegramBotId)) throw inUse();
            let updated = client;
            if (action.kind === "approve" && head) {
              updated = await approve(deps, client, head, action.code);
            } else if (action.kind === "preferences") {
              const { language, voice, muted, detailed } = action;
              updated = await prisma.telegramClient.update({
                where: { id: clientId },
                data: { language, voice, muted, detailed },
              });
            } else if (action.kind === "unlinkGroup") {
              const removed = await prisma.telegramRoute.deleteMany({
                where: {
                  id: action.routeId,
                  clientIds: { has: clientId },
                  groupId: action.groupId,
                },
              });
              if (!removed.count && action.routeId) throw stale();
            } else if (action.kind === "profile") {
              try {
                await syncProfile(await clientApi(deps, client, signal), bot);
              } catch {
                throw new ClientError(
                  "BAD_REQUEST",
                  "Telegram could not update the bot profile. Try again.",
                );
              }
            } else if (action.kind === "refresh") {
              const token = await deps.secrets.load(client.ciphertext, client.id);
              const { identity } = await inspectToken(deps, token, signal);
              let lastError: string | null = null;
              if (client.ownerId) {
                try {
                  await setPrivateMenu(
                    await clientApi(deps, client, signal),
                    client,
                    deps.env.webOrigin,
                  );
                } catch {
                  lastError = "menu";
                }
              }
              updated = await prisma.telegramClient.update({
                where: { id: clientId },
                data: { ...identity, lastError },
              });
            }
            await settingsChanged(deps, actor.userId, true);
            return status(deps, updated);
          });
        },
      ),
    },
  };
}
