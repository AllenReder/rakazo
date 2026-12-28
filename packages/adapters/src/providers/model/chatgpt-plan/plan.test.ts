import { generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import {
  keptModelSettings,
  parseModelSecret,
  serializeModelSecret,
} from "../../../models/model-secret.js";
import { validateModelAuthAvailability } from "../../../models/model-selection.js";
import { resolveModelAuth } from "../../../runtime/pi/models/model-auth-resolution.js";
import { listPiCatalog } from "../../../runtime/pi/models/pi-models.js";
import { importChatGptPlan } from "./import.js";
import { availablePlanModels, CHATGPT_PLAN_PROVIDER } from "./plan.js";
import { revokePlanSession } from "./revoke.js";

it("binds the registration to a verified identity and the visible models on that plan", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const idToken = await new SignJWT({ nonce: "one-attempt" })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer("https://auth.openai.com")
    .setAudience("client")
    .setSubject("first")
    .setExpirationTime("2m")
    .sign(privateKey);
  const grant = {
    clientId: "client",
    nonce: "one-attempt",
    access: "plan-access",
    refresh: "refresh",
    scopes: ["chatgpt.tokens.use.direct"],
    expires: Date.now() + 3600000,
    idToken,
  };
  const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({
      models: [
        { slug: "gpt-6.3-astra", display_name: "Astra", visibility: "list" },
        { slug: "gpt-6-luna", visibility: "hide" },
        { slug: "unrecognized", visibility: "list" },
      ],
    }),
  );
  const connect = (input = grant, subject?: string) =>
    importChatGptPlan(
      input,
      subject ? { subject, clientId: "client", models: [] } : undefined,
      new AbortController().signal,
      request,
      async () => publicKey,
    );
  for (const invalid of [
    { clientId: "other" },
    { nonce: "replay" },
    { scopes: ["openid"] },
    { expires: 1 },
    { access: "sk-fixture" },
  ])
    await expect(connect({ ...grant, ...invalid })).rejects.toThrow("verify");
  await expect(connect(grant, "another")).rejects.toThrow("verify");
  expect(request).not.toHaveBeenCalled();
  const { plan, credential } = await connect(grant, "first");
  expect(request).toHaveBeenCalledWith(
    "https://api.openai.com/v1/models",
    expect.objectContaining({
      headers: { Authorization: "Bearer plan-access" },
      redirect: "error",
    }),
  );
  const entries = availablePlanModels(listPiCatalog(), [plan]).filter(
    (entry) => entry.provider === CHATGPT_PLAN_PROVIDER,
  );
  expect(entries).toMatchObject([{ id: "gpt-6.3-astra", label: "Astra", auth: "oauth" }]);
  const saved = serializeModelSecret({ kind: "oauth", credential, plan });
  expect(validateModelAuthAvailability(CHATGPT_PLAN_PROVIDER, "gpt-6-luna", saved)).toBeTruthy();
  expect(
    validateModelAuthAvailability(CHATGPT_PLAN_PROVIDER, "gpt-6.3-astra", saved),
  ).toBeUndefined();
  const retired = serializeModelSecret({
    kind: "oauth",
    reconnectRequired: true,
    ...keptModelSettings(parseModelSecret(saved)),
  });
  expect(retired).not.toContain("plan-access");
  expect(parseModelSecret(retired)).toMatchObject({ plan });
});

it("rotates a plan token with the issued client id and keeps its model list", async () => {
  const plan = {
    clientId: "client",
    subject: "person",
    models: [{ id: "gpt-6.3-astra", label: "Astra" }],
  };
  const original = serializeModelSecret({
    kind: "oauth",
    plan,
    credential: {
      type: "oauth",
      clientId: plan.clientId,
      access: "old",
      refresh: "refresh",
      expires: 1,
    },
  });
  const persist = vi.fn(async (_value: string) => {});
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(url);
    expect(init.body).toBeInstanceOf(URLSearchParams);
    const params = new URLSearchParams(String(init.body));
    expect(params.get("client_id")).toBe(plan.clientId);
    expect(params.get("resource")).toBe("https://api.openai.com/v1");
    return Response.json({
      scope: "openid resource.invoke chatgpt.tokens.use.direct",
      access_token: "renewed",
      refresh_token: "new-refresh",
      expires_in: 3600,
    });
  });
  try {
    const auth = await resolveModelAuth(original, CHATGPT_PLAN_PROVIDER, { persist });
    expect(calls).toEqual(["https://auth.openai.com/api/accounts/oauth/token"]);
    expect(auth.apiKey).toBe("renewed");
    expect(parseModelSecret(persist.mock.calls[0]![0])).toMatchObject({
      plan,
      credential: { clientId: "client", refresh: "new-refresh" },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("revokes only the plan refresh token and reports an unconfirmed revocation", async () => {
  const plan = { clientId: "client", subject: "person", models: [] };
  const credential = {
    type: "oauth" as const,
    clientId: plan.clientId,
    access: "access",
    refresh: "refresh",
    expires: 1,
  };
  const store = { load: async () => serializeModelSecret({ kind: "oauth", plan, credential }) };
  const row = { id: "secret", ciphertext: "ciphertext" };
  const request = vi.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 400 }),
  );
  expect(await revokePlanSession(store, row, request)).toBe(false);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[0]).toBe("https://auth.openai.com/api/accounts/oauth/revoke");
  expect(Object.fromEntries(new URLSearchParams(String(request.mock.calls[0]?.[1]?.body)))).toEqual(
    { client_id: "client", token: "refresh", token_type_hint: "refresh_token" },
  );
  expect(await revokePlanSession({ ...store, load: async () => "other-key" }, row, request)).toBe(
    false,
  );
  expect(request).toHaveBeenCalledOnce();
});
