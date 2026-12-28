import * as z from "zod";
import type { PiCatalogEntry } from "../../../runtime/pi/models/pi-models.js";

// A separate connection prevents a plan token from powering OpenAI API-key services
// (speech, image generation, etc.). Only the Pi Responses runtime maps it to openai.
export const CHATGPT_PLAN_PROVIDER = "chatgpt-plan";

export const ChatGptPlanSchema = z.object({
  clientId: z.string().min(1),
  subject: z.string().min(1),
  models: z.array(z.object({ id: z.string(), label: z.string() })),
});
export type ChatGptPlan = z.infer<typeof ChatGptPlanSchema>;

export function planCatalog(entries: PiCatalogEntry[]): PiCatalogEntry[] {
  return entries
    .filter((entry) => entry.provider === "openai")
    .map((entry) => ({
      provider: CHATGPT_PLAN_PROVIDER,
      providerName: "ChatGPT plan",
      subscription: true,
      billing: "Uses your ChatGPT plan.",
      auth: "oauth",
      oauthLabel: "Sign in with ChatGPT",
      desktopSignIn: { usageUrl: "https://chatgpt.com/settings/usage" },
      id: entry.id,
      label: entry.label,
      recommended: entry.recommended,
      reasoning: entry.reasoning,
      thinkingLevels: entry.thinkingLevels,
      images: entry.images,
      contextWindow: entry.contextWindow,
      maxTokens: entry.maxTokens,
    }));
}

export function availablePlanModels(
  entries: PiCatalogEntry[],
  plans: Pick<ChatGptPlan, "models">[] = [],
  showSetup = false,
): PiCatalogEntry[] {
  const models = new Map(
    entries
      .filter((entry) => entry.provider === CHATGPT_PLAN_PROVIDER)
      .map((entry) => [entry.id, entry]),
  );
  const offered = new Map<string, PiCatalogEntry>();
  for (const plan of plans) {
    for (const { id, label } of plan.models) {
      const entry = models.get(id);
      if (entry && !offered.has(id)) offered.set(id, { ...entry, label });
    }
  }
  // Before sign-in the settings picker only needs one entry for the connection.
  const first =
    [...models.values()].find((entry) => entry.recommended) ?? models.values().next().value;
  if (showSetup && !offered.size && first) offered.set(first.id, first);
  return [
    ...entries.filter((entry) => entry.provider !== CHATGPT_PLAN_PROVIDER),
    ...offered.values(),
  ];
}
