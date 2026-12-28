import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";

const voiceMode = z.enum(["off", "voice", "always"]);
const language = z.enum(["zh", "en"]);
const preferences = z.object({
  detailed: z.boolean(),
  splitReplies: z.boolean(),
  muted: z.boolean(),
  voice: voiceMode,
  language,
});
const client = preferences.extend({
  id: Id,
  username: z.string(),
  ownerName: z.string().nullable(),
  candidate: z.object({ name: z.string(), code: z.string() }).nullable(),
  expiresAt: z.string().nullable(),
  issue: z.enum(["invalidToken", "inUse", "offline", "blocked", "moved", "menu"]).nullable(),
  groups: z.array(z.object({ id: Id, name: z.string(), paused: z.boolean() })),
});
export type TelegramClientStatus = z.infer<typeof client>;
const target = z.object({ botId: Id });
const action = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approve"), code: z.string().length(6) }),
  preferences.partial().extend({ kind: z.literal("preferences") }),
  z.object({ kind: z.literal("refresh") }),
  z.object({ kind: z.literal("profile") }),
  z.object({ kind: z.literal("sendFile"), artifactId: Id, clientNonce: z.uuid() }),
  z.object({ kind: z.literal("unlinkGroup"), groupId: Id, routeId: Id.optional() }),
  z.object({ kind: z.literal("disconnect") }),
]);

export const telegramClientRpc = {
  telegramClient: {
    get: oc.input(target).output(client.nullable()),
    connect: oc
      .input(
        target.extend({
          token: z.string().trim().min(1).max(256).optional(),
          language: language.optional(),
          replaceId: Id.optional(),
          rePair: z.literal(true).optional(),
        }),
      )
      .output(z.object({ client, link: z.string() })),
    update: oc.input(target.extend({ clientId: Id, action })).output(client.nullable()),
  },
};
