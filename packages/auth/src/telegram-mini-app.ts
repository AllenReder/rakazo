import type { PrismaClient } from "@rakazo/db";
import { isUniqueViolation } from "@rakazo/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";

type VerifyLaunch = (
  botId: string,
  initData: string,
) => Promise<{ ownerId: string; digest: string } | null>;
const refused = () =>
  new APIError("UNAUTHORIZED", { message: "Open this page again from the paired Telegram bot." });

export function telegramMiniApp(prisma: PrismaClient, verify: VerifyLaunch): BetterAuthPlugin {
  return {
    id: "telegram-mini-app",
    schema: {
      session: {
        fields: {
          telegramClientId: { type: "string", required: false, returned: false, input: false },
        },
      },
    },
    endpoints: {
      exchangeTelegramLaunch: createAuthEndpoint(
        "/telegram/launch",
        { method: "POST" },
        async (ctx) => {
          ctx.setHeader("cache-control", "no-store");
          const origin = ctx.headers?.get("origin");
          if (!origin || !(await ctx.context.isTrustedOrigin(origin))) throw refused();
          const { clientId, initData } = (ctx.body ?? {}) as {
            clientId?: unknown;
            initData?: unknown;
          };
          if (
            typeof clientId !== "string" ||
            !/^[a-zA-Z0-9_-]{12,64}$/.test(clientId) ||
            typeof initData !== "string"
          )
            throw refused();
          const load = () =>
            prisma.telegramClient.findFirst({
              where: {
                id: clientId,
                ownerId: { not: null },
                bot: { archivedAt: null, space: { pausedAt: null, deletingAt: null } },
                user: { deactivatedAt: null, accountTeardownStarted: false },
              },
              select: {
                botId: true,
                ownerId: true,
                telegramBotId: true,
                bot: { select: { spaceId: true, userId: true } },
                user: {
                  select: {
                    id: true,
                    email: true,
                    emailVerified: true,
                    name: true,
                    image: true,
                    createdAt: true,
                    updatedAt: true,
                  },
                },
              },
            });
          const link = await load();
          if (!link || link.user.id !== link.bot.userId) throw refused();
          const launch = await verify(link.telegramBotId, initData);
          if (!launch || launch.ownerId !== link.ownerId) throw refused();
          const membership = await prisma.spaceMember.findUnique({
            where: { spaceId_userId: { spaceId: link.bot.spaceId, userId: link.user.id } },
            select: { userId: true },
          });
          if (!membership) throw refused();
          const now = Date.now();
          try {
            await prisma.telegramAction.create({
              data: {
                id: `launch-${launch.digest}`,
                clientId,
                chatId: launch.ownerId,
                payload: {},
                expiresAt: new Date(now + 360_000),
              },
            });
          } catch (error) {
            if (isUniqueViolation(error)) throw refused();
            throw error;
          }
          const session = await ctx.context.internalAdapter.createSession(
            link.user.id,
            true,
            {
              telegramClientId: clientId,
              userAgent: "Telegram Mini App",
              expiresAt: new Date(now + 60 * 60_000),
            },
            true,
          );
          const active = await load();
          if (
            !active ||
            active.ownerId !== launch.ownerId ||
            active.user.id !== link.user.id ||
            active.bot.userId !== link.user.id
          ) {
            await ctx.context.internalAdapter.deleteSession(session.token);
            throw refused();
          }
          await setSessionCookie(ctx, { session, user: link.user }, true);
          return ctx.json({ botId: link.botId, spaceId: link.bot.spaceId });
        },
      ),
    },
  };
}
