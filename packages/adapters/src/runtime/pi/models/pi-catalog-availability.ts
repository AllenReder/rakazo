import { canonicalPiProviderId, usableModelId } from "@rakazo/contracts";
import { modelProviderDefinition } from "../../../models/model-provider-registry.js";
import { parseModelSecret } from "../../../models/model-secret.js";
import { CHATGPT_PLAN_PROVIDER } from "../../../providers/model/chatgpt-plan/plan.js";
import type { PiCatalogAuth, PiCatalogEntry } from "./pi-models.js";
import { listPiCatalog, offeredCatalog } from "./pi-models.js";
import { CHATGPT_OAUTH_PROVIDER } from "./pi-oauth.js";

/** Codex models that ChatGPT Plus/Pro sign-in cannot call. API-key auth still can. */
export const OPENAI_CODEX_CHATGPT_SUBSCRIPTION_EXCLUDED_MODEL_IDS = new Set([
  "gpt-5.3-codex-spark",
]);

export const UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE =
  "This model is not available with your current sign-in. Choose another model in Settings.";

export type ModelCredentialAuthKind = "oauth" | "api_key" | "openai_compatible" | "cli";

export function modelCredentialAuthKindFromPlaintext(plaintext: string): ModelCredentialAuthKind {
  return parseModelSecret(plaintext).kind;
}

/**
 * ChatGPT subscription sign-in cannot call Codex Spark. A stored API key can.
 * Disconnected openai-codex browsing only offers that subscription sign-in, so Spark stays
 * hidden until an API key is stored.
 */
export function catalogModelAvailableForAuth(
  provider: string,
  modelId: string,
  authKind: ModelCredentialAuthKind | "disconnected",
  providerAuth?: PiCatalogAuth,
): boolean {
  if (provider !== CHATGPT_OAUTH_PROVIDER) return true;
  const usesChatGptSubscription =
    authKind === "oauth" ||
    (authKind === "disconnected" && (providerAuth === "oauth" || providerAuth === "both"));
  if (!usesChatGptSubscription) return true;
  return !OPENAI_CODEX_CHATGPT_SUBSCRIPTION_EXCLUDED_MODEL_IDS.has(modelId);
}

/** Catalog entries the given provider credentials can actually call. */
export function listAvailablePiCatalog(
  authByProvider: Readonly<Partial<Record<string, ModelCredentialAuthKind>>> = {},
  authByModel: Readonly<
    Partial<Record<string, Partial<Record<string, ModelCredentialAuthKind | "disconnected">>>>
  > = {},
): PiCatalogEntry[] {
  return listPiCatalog().filter((entry) =>
    catalogModelAvailableForAuth(
      entry.provider,
      entry.id,
      authByModel[entry.provider]?.[entry.id] ?? authByProvider[entry.provider] ?? "disconnected",
      entry.auth,
    ),
  );
}

export function validateModelAuthAvailability(
  provider: string,
  modelId: string,
  credentialPlaintext?: string,
): string | undefined {
  if (!credentialPlaintext) return undefined;
  const parsed = parseModelSecret(credentialPlaintext);
  if (provider === CHATGPT_PLAN_PROVIDER) {
    return parsed.kind === "oauth" && parsed.plan?.models.some((entry) => entry.id === modelId)
      ? undefined
      : UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE;
  }
  if (parsed.kind === "cli") {
    const requested = usableModelId(modelId);
    if (!requested || !(parsed.enabledModelIds ?? []).includes(requested)) {
      return "Choose a model offered by this local CLI connection.";
    }
    return undefined;
  }
  const authKind = modelCredentialAuthKindFromPlaintext(credentialPlaintext);
  const catalogEntry = listPiCatalog().find(
    (item) => item.provider === canonicalPiProviderId(provider) && item.id === modelId,
  );
  if (!catalogModelAvailableForAuth(provider, modelId, authKind, catalogEntry?.auth)) {
    return UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE;
  }
  return undefined;
}

export function modelAuthIsRestricted(provider: string, modelId: string): boolean {
  if (provider === CHATGPT_PLAN_PROVIDER) return true;
  const entry = listPiCatalog().find(
    (item) => item.provider === canonicalPiProviderId(provider) && item.id === modelId,
  );
  if (!entry) return false;
  return (["oauth", "api_key", "openai_compatible", "disconnected"] as const).some(
    (kind) => !catalogModelAvailableForAuth(provider, modelId, kind, entry.auth),
  );
}

export function defaultCatalogModelId(
  provider: string,
  credentialPlaintext?: string,
): string | null {
  const authKind = credentialPlaintext
    ? modelCredentialAuthKindFromPlaintext(credentialPlaintext)
    : "disconnected";
  const authByProvider: Partial<Record<string, ModelCredentialAuthKind>> =
    authKind === "disconnected" ? {} : { [provider]: authKind };
  const entries = offeredCatalog(listAvailablePiCatalog(authByProvider)).filter(
    (item) => item.provider === canonicalPiProviderId(provider),
  );
  return usableModelId((entries.find((item) => item.recommended) ?? entries[0])?.id);
}

/**
 * The model and effort a new subscription sign-in saves. Connect forms preselect the key
 * default, so that untouched choice becomes the plan's default; another picked model stays.
 */
export function subscriptionSignInChoice(
  provider: string,
  modelId: string | undefined,
  thinkingLevel: string | null | undefined,
): { modelId: string | undefined; thinkingLevel: string | null | undefined } {
  const definition = modelProviderDefinition(canonicalPiProviderId(provider));
  const preset = definition?.subscriptionModel;
  const untouched = !modelId || modelId === definition?.recommendedModel || modelId === preset?.id;
  if (!preset || !untouched) return { modelId, thinkingLevel };
  return { modelId: preset.id, thinkingLevel: thinkingLevel || preset.thinkingLevel };
}
