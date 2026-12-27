import type { ProductEvent } from "@rakazo/contracts";
import { isRunTerminalEvent } from "@rakazo/core";
import { routineDelivery, runAsTenant } from "@rakazo/db";
import type { Chat } from "./session.js";

type Delivery = { show: "all" | "committed" | "none"; silent: boolean };

export async function runDelivery(chat: Chat, runId: string): Promise<Delivery> {
  const { actor, deps, route } = chat;
  const run = await runAsTenant(actor, () =>
    deps.prisma.run.findUnique({
      where: { id: runId, spaceId: actor.spaceId },
      select: { routineDelivery: true, routineId: true, routine: { select: { notify: true } } },
    }),
  );
  if (!run) return { show: "none", silent: true };
  const delivery = routineDelivery(run.routineDelivery, runId, "runs");
  // The source thread still carries live deltas for group-only runs. Its own transcript
  // is not an authorized destination. The group receives a separate final message.
  if (delivery && (!delivery.originalChat || delivery.sourceThreadId !== route.threadId))
    return { show: "none", silent: true };
  return {
    show: delivery || (run.routineId && route.groupId) ? "committed" : "all",
    silent: run.routine?.notify === false,
  };
}

/** One check per live run, including when resuming midway through its event stream. */
export function deliveryFor(chat: Chat) {
  const active = new Map<string, Delivery>();
  return async (event: ProductEvent): Promise<Chat | null> => {
    if (event.type === "thread.cleared") active.clear();
    const { runId } = event;
    let silent = false;
    if (runId) {
      const rule = active.get(runId) ?? (await runDelivery(chat, runId));
      if (isRunTerminalEvent(event)) active.delete(runId);
      else active.set(runId, rule);
      if (
        rule.show === "none" ||
        (rule.show === "committed" &&
          !["thread.message.created", "thread.message.updated", "run.failed"].includes(event.type))
      )
        return null;
      silent = rule.silent;
    }
    if (!silent && (event.type === "thread.message.created" || event.type === "run.failed")) {
      const state = await runAsTenant(chat.actor, () =>
        chat.deps.prisma.threadRead.findUnique({
          where: { threadId_userId: { threadId: chat.route.threadId, userId: chat.actor.userId } },
          select: { muted: true, snoozedUntil: true },
        }),
      );
      silent = Boolean(state?.muted || (state?.snoozedUntil && state.snoozedUntil > new Date()));
    }
    return silent ? { ...chat, quiet: true } : chat;
  };
}
