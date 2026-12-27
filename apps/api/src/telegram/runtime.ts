import type { ClientUpdate, TelegramMessage } from "@rakazo/adapters/telegram-client";
import { abortableDelay, ClientError, streamOpenRetryMs } from "@rakazo/core";
import { IsolationError, LeaseHeldError, runAsSystem, withLease } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Connection } from "./connections.js";
import { CLIENT_CHANGES, clientApi, settingsChanged } from "./connections.js";
import type { Receiver, Server } from "./session.js";

type Running = { revision: string; stop: AbortController; done: Promise<void> };

export async function startTelegramClients(server: Server, shutdown: AbortSignal) {
  const { deps } = server;
  const active = new Map<string, Running>();
  let reloading: Promise<void> | undefined;
  let dirty = false;
  const reconcile = async () => {
    const clients = await deps.prisma.telegramClient.findMany({
      where: {
        user: { deactivatedAt: null, accountTeardownStarted: false },
        bot: { archivedAt: null, space: { deletingAt: null, pausedAt: null } },
      },
      include: { routes: { orderBy: { id: "asc" } } },
    });
    if (shutdown.aborted) return;
    for (const [id, entry] of active) {
      if (!clients.some((c) => c.id === id)) {
        entry.stop.abort();
        active.delete(id);
      }
    }
    for (const row of clients) {
      const { routes, ...client } = row;
      const revision = JSON.stringify([
        client.username,
        client.ownerId,
        client.language,
        client.detailed,
        client.muted,
        client.voice,
        routes.map((r) => [r.id, r.paused]),
      ]);
      const previous = active.get(client.id);
      if (previous?.revision === revision) continue;
      previous?.stop.abort();
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, shutdown]);
      const done = runClient(server, client, signal);
      active.set(client.id, { revision, stop, done });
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
    await Promise.all(Array.from(active.values(), (entry) => entry.done));
  };
}

async function runClient(server: Server, client: Connection, signal: AbortSignal) {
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
          const current = await prisma.telegramClient.findUnique({
            where: { id: client.id, ownerId: client.ownerId },
            include: { routes: true },
          });
          if (!current) return;
          client.offset = current.offset;
          const watchers = current.routes
            .filter((r) => !r.paused)
            .map((route) => follow(receiver, route));
          const setup = client.ownerId ? configureBot(receiver) : undefined;
          try {
            await poll(receiver, receiveUpdates);
          } finally {
            closed.abort();
            await Promise.allSettled([setup, ...watchers]);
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
      const updates = await api.call("getUpdates", {
        offset: client.offset,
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
          offset: client.offset,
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
        const offset = updates[next - 1]!.update_id + 1;
        const saved = await deps.prisma.telegramClient.updateMany({
          where: { id: client.id, offset: client.offset },
          data: { offset },
        });
        if (!saved.count) return;
        client.offset = offset;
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
