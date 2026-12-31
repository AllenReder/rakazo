import type { KeyObject } from "node:crypto";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { ClientUpdate, TelegramMessage } from "@rakazo/adapters/telegram-client";
import { telegramMiniApp } from "@rakazo/auth/telegram-mini-app";
import { abortableDelay, ClientError, streamOpenRetryMs } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  followRosterChanges,
  IsolationError,
  LeaseHeldError,
  runAsSystem,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Connection, Route } from "./connections.js";
import { CLIENT_CHANGES, clientApi, settingsChanged } from "./connections.js";
import type { Receiver, Server } from "./session.js";

export function telegramClientAuth(prisma: PrismaClient, messagingIds?: string[], key?: KeyObject) {
  return telegramMiniApp(prisma, async (id, data) =>
    messagingIds?.includes(id)
      ? null
      : (await import("@rakazo/adapters/telegram-client")).verifyTelegramLaunch(id, data, key),
  );
}

type Running = { revision: string; stop: AbortController };
type RunningClient = {
  client: Connection;
  routes: Route[];
  stop: AbortController;
  changed?: () => void;
};

// Aborted work may still be releasing its lease or unwinding a stream when shutdown begins.
function track(tasks: Set<Promise<void>>, task: Promise<void>, signal: AbortSignal) {
  const done = bestEffort("Telegram client", task, signal).finally(() => tasks.delete(done));
  tasks.add(done);
}

export async function startTelegramClients(server: Server, shutdown: AbortSignal) {
  const { deps } = server;
  const active = new Map<string, RunningClient>();
  const running = new Set<Promise<void>>();
  const rosters = new Map<string, Running>();
  let reloading: Promise<void> | undefined;
  let dirty = false;
  const reconcile = async () => {
    const known = await deps.prisma.telegramClient.findMany({
      include: {
        user: { select: { deactivatedAt: true, accountTeardownStarted: true } },
        bot: {
          select: {
            spaceId: true,
            userId: true,
            archivedAt: true,
            space: { select: { deletingAt: true, pausedAt: true } },
          },
        },
        routes: true,
      },
    });
    if (shutdown.aborted) return;
    const scopes = new Map<string, Set<string>>();
    for (const { userId, bot } of known) {
      const spaces = scopes.get(userId) ?? new Set<string>();
      spaces.add(bot.spaceId);
      scopes.set(userId, spaces);
    }
    // Keep watching an archived bot's space so restoration also resumes the client.
    for (const [id, watcher] of rosters) {
      if (!scopes.has(id)) {
        watcher.stop.abort();
        rosters.delete(id);
      }
    }
    if (deps.realtime)
      for (const [userId, ids] of scopes) {
        const spaceIds = [...ids].sort();
        const revision = JSON.stringify(spaceIds);
        const watcher = rosters.get(userId);
        if (watcher?.revision === revision) continue;
        watcher?.stop.abort();
        const stop = new AbortController();
        const signal = AbortSignal.any([stop.signal, shutdown]);
        track(running, watchRoster(deps.realtime, userId, spaceIds, changed, signal), signal);
        rosters.set(userId, { revision, stop });
      }
    const memberships = known.length
      ? await deps.prisma.spaceMember.findMany({
          where: {
            OR: [...scopes].map(([userId, spaces]) => ({ userId, spaceId: { in: [...spaces] } })),
          },
          select: { userId: true, spaceId: true },
        })
      : [];
    if (shutdown.aborted) return;
    const members = new Set(memberships.map((m) => JSON.stringify([m.userId, m.spaceId])));
    const clients = known.filter(
      ({ userId, user, bot, telegramBotId }) =>
        !user.deactivatedAt &&
        !user.accountTeardownStarted &&
        !bot.archivedAt &&
        !bot.space.deletingAt &&
        !bot.space.pausedAt &&
        bot.userId === userId &&
        members.has(JSON.stringify([userId, bot.spaceId])) &&
        !deps.env.telegramMessagingIds?.includes(telegramBotId),
    );
    const enabled = new Set(clients.map((c) => c.id));
    for (const [id, entry] of active) {
      if (!enabled.has(id)) {
        entry.stop.abort();
        active.delete(id);
      }
    }
    const inactive = known.filter((c) => !enabled.has(c.id)).map((c) => c.id);
    if (inactive.length) {
      await deps.prisma.session.deleteMany({ where: { telegramClientId: { in: inactive } } });
      const paused = await deps.prisma.telegramRoute.updateMany({
        where: { groupId: { not: null }, clientIds: { hasSome: inactive }, paused: false },
        data: { paused: true },
      });
      if (paused.count) {
        dirty = true;
        return;
      }
    }
    for (const row of clients) {
      const { routes, bot: _bot, user: _user, ...client } = row;
      const previous = active.get(client.id);
      if (previous && previous.client.ownerId === client.ownerId) {
        // Do not interrupt a private reply or the action that connected a group.
        const { detailed, splitReplies, muted, voice, language, username, lastError } = client;
        Object.assign(previous.client, {
          detailed,
          splitReplies,
          muted,
          voice,
          language,
          username,
          lastError,
        });
        previous.routes = routes;
        previous.changed?.();
        continue;
      }
      previous?.stop.abort();
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, shutdown]);
      const entry = { client, routes, stop };
      active.set(client.id, entry);
      track(running, runClient(server, entry, signal), signal);
    }
  };
  const reload = () => {
    dirty = true;
    reloading ??= runAsSystem("reload personal Telegram connections", async () => {
      try {
        while (dirty && !shutdown.aborted) {
          dirty = false;
          await reconcile();
        }
      } finally {
        reloading = undefined;
      }
    });
    return reloading;
  };
  const changed = () => void bestEffort("reload Telegram clients", reload());
  const unsubscribe = await deps.realtime?.subscribe(CLIENT_CHANGES, changed);
  const unwatch = deps.realtime?.watchConnection?.(changed);
  await reload();
  return async () => {
    unwatch?.();
    await unsubscribe?.();
    await reloading;
    await Promise.all(running);
  };
}

async function watchRoster(
  realtime: RealtimeFanout,
  userId: string,
  spaceIds: string[],
  changed: () => void,
  signal: AbortSignal,
) {
  let retries = 0;
  while (!signal.aborted) {
    try {
      for await (const _ of followRosterChanges(
        realtime,
        userId,
        async () => ({ spaceIds, threadIds: [] }),
        signal,
        0,
      )) {
        retries = 0;
        changed();
      }
    } catch {
      if (!retries && !signal.aborted) getLogger().warn("Telegram access watcher reconnecting");
    }
    if (!signal.aborted) await abortableDelay(streamOpenRetryMs(undefined, retries++), signal);
  }
}

async function runClient(server: Server, entry: RunningClient, signal: AbortSignal) {
  const { client } = entry;
  const { prisma } = server.deps;
  let attempts = 0;
  while (!signal.aborted) {
    try {
      await withLease(
        prisma,
        `telegram-client:${client.telegramBotId}`,
        {
          ttlMs: 60_000,
          signal,
          onRenew: async () =>
            Boolean(
              await prisma.telegramClient.findUnique({
                where: {
                  id: client.id,
                  ownerId: client.ownerId,
                  bot: {
                    userId: client.userId,
                    archivedAt: null,
                    space: {
                      pausedAt: null,
                      deletingAt: null,
                      memberships: { some: { userId: client.userId } },
                    },
                  },
                  user: { deactivatedAt: null, accountTeardownStarted: false },
                },
                select: { id: true },
              }),
            ),
        },
        async (lease) => {
          const closed = new AbortController();
          const stop = AbortSignal.any([lease.signal, closed.signal]);
          const api = await clientApi(server.deps, client, stop);
          const receiver = { ...server, api, client, signal: stop };
          const { receiveUpdates, configureBot } = await import("./inbound.js");
          const { follow } = await import("./outbound.js");
          attempts = 0;
          const observed = entry.routes;
          const current = await prisma.telegramClient.findUnique({
            where: { id: client.id, ownerId: client.ownerId },
            include: { routes: true },
          });
          if (!current || stop.aborted) return;
          client.offset = current.offset;
          client.offsetAt = current.offsetAt;
          // The last lease holder may have committed a later cursor. A concurrent
          // roster event wins over this read if the desired routes changed during it.
          if (entry.routes === observed) entry.routes = current.routes;
          const watchers = new Map<string, AbortController>();
          const pending = new Set<Promise<void>>();
          let language: string | undefined;
          let setup = Promise.resolve();
          let checkingMenu = false;
          const checkMenu = () => {
            if (checkingMenu || stop.aborted || !client.ownerId || client.lastError !== "menu")
              return;
            // Telegram can still return the previous button for over a minute after a
            // successful write. Give it time to propagate, then repair once on this lease.
            checkingMenu = true;
            const recheck = abortableDelay(120_000, stop).then(async () => {
              if (stop.aborted || client.lastError !== "menu") return;
              setup = setup.then(() => configureBot(receiver, true));
              await setup;
            });
            track(
              pending,
              recheck.finally(() => {
                checkingMenu = false;
              }),
              stop,
            );
          };
          entry.changed = () => {
            if (stop.aborted) return;
            const routes = entry.routes.filter((r) => !r.paused);
            for (const [id, controller] of watchers) {
              if (!routes.some((r) => r.id === id)) {
                controller.abort();
                watchers.delete(id);
              }
            }
            for (const route of routes) {
              if (watchers.has(route.id)) continue;
              const controller = new AbortController();
              watchers.set(route.id, controller);
              const signal = AbortSignal.any([stop, controller.signal]);
              track(pending, follow({ ...receiver, signal }, route), signal);
            }
            if (client.ownerId && client.language !== language) {
              language = client.language;
              setup = setup.then(() => configureBot(receiver)).then(checkMenu);
            } else checkMenu();
          };
          try {
            entry.changed();
            await poll(receiver, receiveUpdates);
          } finally {
            entry.changed = undefined;
            closed.abort();
            await Promise.allSettled([setup, ...pending]);
          }
        },
      );
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof LeaseHeldError))
        getLogger().warn("Telegram client interrupted, reconnecting");
    }
    if (
      !(await prisma.telegramClient
        .findUnique({ where: { id: client.id, ownerId: client.ownerId }, select: { id: true } })
        .catch(() => true))
    )
      return;
    await abortableDelay(streamOpenRetryMs(undefined, attempts++), signal);
  }
}

export async function issue(receiver: Receiver, kind: Connection["lastError"]) {
  const { client, deps } = receiver;
  if (client.lastError === kind) return;
  const changed = await deps.prisma.telegramClient.updateMany({
    where: { id: client.id },
    data: { lastError: kind },
  });
  client.lastError = kind;
  if (changed.count) await settingsChanged(deps, client.userId);
}

/** Media in an album arrives as separate updates. Never group two senders, chats or albums. */
function updateBatches(updates: ClientUpdate[]) {
  const batches: ClientUpdate[][] = [];
  const albums = new Map<string, ClientUpdate[]>();
  for (const update of updates) {
    const m = update.message;
    const key = m?.media_group_id ? albumKey(m) : undefined;
    if (!key) {
      batches.push([update]);
      continue;
    }
    let album = albums.get(key);
    if (!album) {
      album = [];
      albums.set(key, album);
      batches.push(album);
    }
    album.push(update);
  }
  return batches;
}
function albumKey(m: TelegramMessage) {
  return JSON.stringify([m.chat.id, m.from?.id, m.media_group_id]);
}

async function poll(
  receiver: Receiver,
  receive: (r: Receiver, batch: ClientUpdate[]) => Promise<void>,
) {
  const { api, client, deps, signal } = receiver;
  const { TelegramRequestError } = await import("@rakazo/adapters/telegram-client");
  let failures = 0;
  let pruneAt = 0;
  const types = [
    "message",
    "edited_message",
    "callback_query",
    "message_reaction",
    "my_chat_member",
    "chat_member",
    "stopped_message_generation",
  ];
  while (!signal.aborted) {
    try {
      if (Date.now() >= pruneAt) {
        await deps.prisma.telegramAction.deleteMany({
          where: { clientId: client.id, expiresAt: { lte: new Date() } },
        });
        pruneAt = Date.now() + 60 * 60_000;
      }
      // Telegram retains updates for 24 hours and can pick a lower ID after a week
      // of inactivity. After two days there is nothing left for the old offset to confirm.
      const offset = Date.now() - client.offsetAt.getTime() > 48 * 60 * 60_000 ? 0 : client.offset;
      const updates = await api.call("getUpdates", {
        offset,
        timeout: 30,
        limit: 80,
        allowed_updates: types,
      });
      if (client.lastError && ["offline", "invalidToken", "inUse"].includes(client.lastError))
        await issue(receiver, null);
      if (!updates.length) {
        failures = 0;
        continue;
      }
      if (updates.at(-1)?.message?.media_group_id) {
        // Do not acknowledge an incomplete album until its tail is durable.
        await abortableDelay(440, signal);
        const joined = await api.call("getUpdates", {
          offset,
          timeout: 0,
          limit: 100,
          allowed_updates: types,
        });
        if (joined.length > updates.length) updates.splice(0, updates.length, ...joined);
      }
      // A full page can end in the middle of an album. Leave the whole tail unconfirmed.
      const tail = updates.at(-1)?.message;
      if (tail?.media_group_id && updates.length === 100) {
        const start = updates.findIndex((u) => u.message && albumKey(u.message) === albumKey(tail));
        if (start > 0) updates.splice(start);
      }
      const handled = new Set<ClientUpdate>();
      let next = 0;
      for (const batch of updateBatches(updates)) {
        signal.throwIfAborted();
        try {
          await receive(receiver, batch);
        } catch (error) {
          signal.throwIfAborted();
          // Consuming an old message must not trap later updates behind a permanent refusal.
          if (
            !(
              error instanceof IsolationError ||
              error instanceof ClientError ||
              (error instanceof TelegramRequestError &&
                ["notFound", "rejected", "blocked", "unchanged"].includes(error.kind))
            )
          )
            throw error;
        }
        // Only advance past a contiguous, handled prefix, even with interleaved albums.
        for (const update of batch) handled.add(update);
        while (next < updates.length && handled.has(updates[next]!)) next++;
        const progress = { offset: updates[next - 1]!.update_id + 1, offsetAt: new Date() };
        const saved = await deps.prisma.telegramClient.updateMany({
          where: { id: client.id, offset: client.offset },
          data: progress,
        });
        if (!saved.count) return;
        Object.assign(client, progress);
      }
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      const failure = error instanceof TelegramRequestError ? error.kind : "offline";
      const permanent = failure === "invalidToken" || failure === "inUse";
      await bestEffort(
        "Telegram connection status",
        issue(receiver, permanent ? failure : "offline"),
      );
      const retryAfter = error instanceof TelegramRequestError ? error.retryAfter : undefined;
      await abortableDelay(
        retryAfter
          ? retryAfter * 1000
          : permanent
            ? 45_000
            : streamOpenRetryMs(undefined, failures++),
        signal,
      );
    }
  }
}
