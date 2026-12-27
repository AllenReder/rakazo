// Scrub the signed URL before router state, monitoring and attribution. Start the
// exchange while React and the language catalog load, once even under StrictMode.
function launch() {
  if (location.pathname !== "/telegram") return;
  const url = new URL(location.href);
  history.replaceState(history.state, "", url.pathname);
  if (window.external && "notify" in window.external && url.hash.includes("tgWebAppData="))
    document.documentElement.dataset.telegram = "true";
  return import("./exchange")
    .then(({ exchange }) => exchange(url))
    .catch(() => ({ error: "offline" as const }));
}

if ("TelegramWebviewProxy" in window) document.documentElement.dataset.telegram = "true";
export const telegramLaunch = launch();
