import {
  assertModelProviderAllowed,
  CHATGPT_PLAN_PROVIDER,
  hasMultipleAccounts,
  importChatGptPlan,
  modelCreditOfferings,
  planHostId,
  serializeModelSecret,
} from "@rakazo/adapters";
import type { Actor, DesktopModelIntent } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { accountPreferencesChangesScope } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterContext } from "../routes/context.js";
import {
  modelConnectionTarget,
  persistModelCredential,
  prepareModelReconnectSettings,
} from "./model-credentials.js";

export function desktopModelRoutes({ deps, authed, codexCatalog }: RouterContext) {
  async function desktopTarget(actor: Actor, input: DesktopModelIntent) {
    if (actor.userId !== input.userId || actor.spaceId !== input.spaceId)
      throw new ClientError("FORBIDDEN", "Your account changed. Start sign-in again.");
    assertModelProviderAllowed(CHATGPT_PLAN_PROVIDER);
    if (
      modelCreditOfferings() ||
      deps.billing?.modelCreditsEnabled ||
      (await hasMultipleAccounts(deps.prisma))
    )
      throw new ClientError("FORBIDDEN", "ChatGPT plan requires a personal, single-user server.");
    const target = await modelConnectionTarget(
      deps,
      actor,
      CHATGPT_PLAN_PROVIDER,
      input.credentialId,
    );
    const retained = await prepareModelReconnectSettings(deps, actor, target);
    if (target && !retained.settings.plan)
      throw new ClientError("BAD_REQUEST", "Reconnect as a new ChatGPT plan.");
    return retained;
  }

  return {
    prepareDesktopSignIn: authed.models.prepareDesktopSignIn.handler(async ({ context, input }) => {
      const { settings } = await desktopTarget(context.actor, input);
      await planHostId(deps.dataDir);
      return { clientId: settings.plan?.clientId };
    }),
    finishDesktopSignIn: authed.models.finishDesktopSignIn.handler(async ({ context, input }) => {
      const { actor } = context;
      const { settings, expectedSecret } = await desktopTarget(actor, input);
      const { credential, plan } = await importChatGptPlan(
        input.grant,
        settings.plan,
        context.signal ?? new AbortController().signal,
      );
      const modelId =
        plan.models.find((model) => model.id === input.modelId)?.id ?? plan.models[0]!.id;
      const saved = await persistModelCredential(
        deps,
        actor,
        {
          provider: CHATGPT_PLAN_PROVIDER,
          credentialId: input.credentialId,
          plaintext: serializeModelSecret({ ...settings, kind: "oauth", credential, plan }),
          label: "ChatGPT plan",
          expectedSecret,
          modelId,
          scope: input.scope,
          makeDefault: input.makeDefault,
          signal: context.signal,
        },
        codexCatalog,
      );
      await bestEffort(
        "signal a saved model sign-in",
        deps.events?.publishSpaceChange?.(
          accountPreferencesChangesScope(actor.userId),
          "preferences",
        ),
      );
      return saved;
    }),
  };
}
