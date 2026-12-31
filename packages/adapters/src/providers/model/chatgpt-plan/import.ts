import type { DesktopModelGrant } from "@rakazo/contracts";
import {
  ClientError,
  cancelResponseBody,
  deadlineSignal,
  readBoundedJsonResponse,
} from "@rakazo/core";
import type { JWTVerifyGetKey } from "jose";
import * as z from "zod";
import { listPiCatalog } from "../../../runtime/pi/models/pi-models.js";
import type { ChatGptPlan } from "./plan.js";
import { CHATGPT_PLAN_PROVIDER } from "./plan.js";

const issuer = "https://auth.openai.com";
let signingKeys: JWTVerifyGetKey | undefined;
const catalogSchema = z.object({
  models: z.array(
    z.object({
      slug: z.string(),
      visibility: z.string().optional(),
      display_name: z.string().optional(),
    }),
  ),
});

export async function importChatGptPlan(
  grant: DesktopModelGrant,
  previous: ChatGptPlan | undefined,
  signal: AbortSignal,
  request = fetch,
  keys?: JWTVerifyGetKey,
) {
  const refused = () =>
    new ClientError("BAD_REQUEST", "Could not verify your ChatGPT plan. Sign in again.");
  if (
    grant.expires <= Date.now() ||
    grant.clientId === "dynamic_agent_client" ||
    grant.access.startsWith("sk-") ||
    !grant.scopes.includes("chatgpt.tokens.use.direct") ||
    (previous && previous.clientId !== grant.clientId)
  )
    throw refused();
  const { createRemoteJWKSet, jwtVerify } = await import("jose");
  signingKeys ??= createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer));
  const jwks = keys ?? signingKeys;
  const { payload } = await jwtVerify(grant.idToken, jwks, {
    issuer,
    audience: grant.clientId,
    requiredClaims: ["exp", "nonce", "sub"],
    algorithms: ["RS256"],
  }).catch(() => {
    throw refused();
  });
  if (
    !payload.sub ||
    payload.nonce !== grant.nonce ||
    (previous && previous.subject !== payload.sub)
  )
    throw refused();

  const deadline = deadlineSignal(15000, signal);
  const catalog = await request("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${grant.access}` },
    redirect: "error",
    signal: deadline,
  })
    .then(async (response) => {
      if (!response.ok) {
        cancelResponseBody(response);
        throw refused();
      }
      return catalogSchema.parse(
        await readBoundedJsonResponse(response, 2 * 1024 * 1024, deadline),
      );
    })
    .catch(() => {
      throw new ClientError(
        "BAD_REQUEST",
        "Could not load models for your ChatGPT plan. Try again.",
      );
    });
  const supported = new Set(
    listPiCatalog()
      .filter((entry) => entry.provider === CHATGPT_PLAN_PROVIDER)
      .map((entry) => entry.id),
  );
  const models = catalog.models
    .filter((entry) => entry.visibility === "list" && supported.has(entry.slug))
    .map((entry) => ({ id: entry.slug, label: entry.display_name || entry.slug }));
  if (!models.length)
    throw new ClientError("BAD_REQUEST", "Your ChatGPT plan has no supported models.");
  const plan: ChatGptPlan = { clientId: grant.clientId, subject: payload.sub, models };
  const { access, refresh, expires, clientId, scopes, idToken } = grant;
  return {
    plan,
    credential: { type: "oauth" as const, access, refresh, expires, clientId, scopes, idToken },
  };
}
