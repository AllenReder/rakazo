import { openaiChatGPTOAuth } from "@earendil-works/pi-ai/oauth";
import { DesktopModelGrantSchema } from "@rakazo/contracts";
import { planHostId } from "./host.js";

export async function signInWithChatGpt(
  directory: string,
  registeredClientId: string | undefined,
  open: (url: string) => Promise<unknown>,
  signal: AbortSignal,
) {
  const deviceId = await planHostId(directory);
  signal.throwIfAborted();
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const credential = await openaiChatGPTOAuth
    .login(
      {
        signal: lifetime,
        notify(event) {
          if (event.type === "auth_url") void open(event.url).catch(() => controller.abort());
        },
        // Pi races the automatic loopback against manual input. Never expose a callback URL.
        prompt: () =>
          new Promise<string>((_, reject) => {
            lifetime.throwIfAborted();
            lifetime.addEventListener("abort", () => reject(new Error("Sign-in cancelled.")), {
              once: true,
            });
          }),
      },
      { getDeviceId: () => deviceId, agentName: "Rakazo", registeredClientId },
    )
    .finally(() => controller.abort());
  return DesktopModelGrantSchema.parse(credential);
}
