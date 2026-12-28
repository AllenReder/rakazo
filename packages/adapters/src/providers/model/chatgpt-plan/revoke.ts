import type { SecretStore } from "@rakazo/adapter-kit";
import { cancelResponseBody, retry } from "@rakazo/core";
import { readModelCredential } from "../../../models/model-credential-read.js";
import { parseModelSecret } from "../../../models/model-secret.js";

/** The transaction already removed the connection. Never retry a database write for a remote failure. */
export async function revokePlanSession(
  store: Pick<SecretStore, "load">,
  row: { id: string; ciphertext: string },
  request = fetch,
): Promise<boolean> {
  try {
    const secret = parseModelSecret(
      await readModelCredential(store, row.ciphertext, row.id, "connection"),
    );
    if (secret.kind !== "oauth" || !secret.plan) return false;
    if (secret.reconnectRequired) return true;
    const body = new URLSearchParams({
      client_id: secret.plan.clientId,
      token: secret.credential.refresh,
      token_type_hint: "refresh_token",
    });
    return await retry(
      async () => {
        const response = await request("https://auth.openai.com/api/accounts/oauth/revoke", {
          method: "POST",
          body,
          redirect: "error",
          signal: AbortSignal.timeout(4000),
        });
        cancelResponseBody(response);
        if (response.status >= 500) throw new Error("Revocation service unavailable.");
        return response.status === 200;
      },
      { attempts: 2, retryable: () => true },
    );
  } catch {
    return false;
  }
}
