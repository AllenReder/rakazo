import { DesktopModelIntentSchema } from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import type { WebContents } from "electron";
import { app, dialog } from "electron";
import { permissionTarget } from "../desktop-state.js";
import { t } from "../i18n.js";
import { handleIpc, sentFrom } from "../ipc/ipc.js";

/** Only the installed main process sees the grant. The renderer cannot choose its destination. */
export function registerModelSignIn(
  open: (url: string) => Promise<unknown>,
  reveal: (sender: WebContents) => void,
) {
  let current: AbortController | undefined;
  const cancel = () => current?.abort();
  handleIpc("desktop.oauth.cancelModel", cancel);
  handleIpc("desktop.oauth.signInModel", async (event, raw) => {
    const input = DesktopModelIntentSchema.parse(raw);
    const origin = secureHttpOrigin(permissionTarget()?.url);
    if (!origin || current) throw new Error("Model sign-in unavailable.");
    const attempt = new AbortController();
    current = attempt;
    const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(5 * 60_000)]);
    const { sender } = event;
    const abort = () => attempt.abort();
    sender.once("destroyed", abort);
    try {
      const { createMiniRpc, signInWithChatGpt } = await import("../desktop-services.js");
      const rpc = createMiniRpc(
        origin,
        async (url, init) => {
          signal.throwIfAborted();
          if (
            new URL(url).origin !== origin ||
            !sentFrom("app", event) ||
            secureHttpOrigin(permissionTarget()?.url) !== origin
          )
            throw new Error("Server changed.");
          return sender.session.fetch(url, { ...init, bypassCustomProtocolHandlers: true });
        },
        input.spaceId,
        input.userId,
      );
      const { clientId } = await rpc.models.prepareDesktopSignIn(input, { signal });
      signal.throwIfAborted();
      const { response } = await dialog.showMessageBox({
        message: t("Connect your ChatGPT plan to this server?"),
        detail: t(
          "{server} will store and refresh your sign-in and use your ChatGPT plan for model requests. You can manage usage in ChatGPT settings.",
          { server: origin },
        ),
        buttons: [t("Cancel"), t("Continue with ChatGPT")],
        cancelId: 0,
        defaultId: 1,
      });
      if (response !== 1 || !sentFrom("app", event)) return null;
      const grant = await signInWithChatGpt(app.getPath("userData"), clientId, open, signal);
      const saved = await rpc.models.finishDesktopSignIn({ ...input, grant }, { signal });
      if (sentFrom("app", event)) reveal(sender);
      return saved;
    } catch {
      if (attempt.signal.aborted) return null;
      // Neither upstream HTTP errors nor failed RPC inputs may reach IPC or error reports.
      throw new Error("Model sign-in failed.");
    } finally {
      sender.removeListener("destroyed", abort);
      current = undefined;
    }
  });
  return cancel;
}
