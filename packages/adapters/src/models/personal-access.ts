import { MESSAGING_EMAIL_SUFFIX } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { modelCreditOfferings } from "../model-credits/offerings.js";

export async function hasMultipleAccounts(prisma: PrismaClient) {
  const people = await runAsSystem("check that personal model access serves one person", () =>
    prisma.user.count({
      where: {
        deactivatedAt: null,
        NOT: { email: { endsWith: MESSAGING_EMAIL_SUFFIX } },
        members: { some: { spaceMemberships: { some: {} } } },
      },
    }),
  );
  return people > 1;
}

export async function canUseChatGptPlan(prisma: PrismaClient, billingEnabled: boolean | undefined) {
  return !modelCreditOfferings() && !billingEnabled && !(await hasMultipleAccounts(prisma));
}
