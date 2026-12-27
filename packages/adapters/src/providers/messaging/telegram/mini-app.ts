import type { KeyObject } from "node:crypto";
import { createHash, createPublicKey, verify } from "node:crypto";

// Telegram's production key. A Bot API token alone cannot sign a Rakazo login.
// https://core.telegram.org/bots/webapps#validating-data-for-third-party-use
const productionKey = createPublicKey({
  format: "jwk",
  key: {
    kty: "OKP",
    crv: "Ed25519",
    x: Buffer.from(
      "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d",
      "hex",
    ).toString("base64url"),
  },
});

export function verifyTelegramLaunch(
  botId: string,
  initData: string,
  key: KeyObject = productionKey,
  now = Date.now(),
) {
  if (!initData || initData.length > 16384 || !/^\d+$/.test(botId)) return null;
  const fields = new URLSearchParams(initData);
  const entries = [...fields];
  if (
    new Set(fields.keys()).size !== entries.length ||
    entries.some(([k, v]) => !/^\w+$/.test(k) || /[\r\n]/.test(v))
  )
    return null;
  const authTime = Number(fields.get("auth_date"));
  const signature = fields.get("signature");
  const age = now / 1000 - authTime;
  if (!signature || !Number.isSafeInteger(authTime) || age < -30 || age > 300) return null;
  const bytes = Buffer.from(signature, "base64url");
  if (bytes.length !== 64) return null;
  fields.delete("signature");
  fields.delete("hash");
  fields.sort();
  const data = Buffer.from(
    `${botId}:WebAppData\n${[...fields].map(([k, v]) => `${k}=${v}`).join("\n")}`,
  );
  if (!verify(null, data, key, bytes)) return null;
  try {
    const user = JSON.parse(fields.get("user") ?? "null") as {
      id?: number;
      is_bot?: boolean;
    } | null;
    if (!user || user.is_bot || !user.id || !Number.isSafeInteger(user.id) || user.id < 1)
      return null;
    return {
      ownerId: String(user.id),
      digest: createHash("sha256").update(data).digest("base64url"),
    };
  } catch {
    return null;
  }
}
