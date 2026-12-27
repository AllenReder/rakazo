// Keep the signed launch out of router state, monitoring, attribution and subsequent URLs.
let launch: URL | undefined;
if (location.pathname === "/telegram") {
  launch = new URL(location.href);
  history.replaceState(history.state, "", launch.pathname);
}
const root = document.documentElement;
if ("TelegramWebviewProxy" in window) root.dataset.telegram = "true";
else if (window.external && "notify" in window.external) {
  // Some desktop hosts use external.notify. Remember only the host across the login redirect.
  const incoming = launch?.hash.includes("tgWebAppData=");
  if (incoming) root.dataset.telegram = "true";
  try {
    if (incoming) sessionStorage.setItem("rakazo.telegram.host", "1");
    else if (sessionStorage.getItem("rakazo.telegram.host")) root.dataset.telegram = "true";
  } catch {
    // Storage may be disabled by the embedded browser.
  }
}

export function takeTelegramLaunch() {
  const data = launch;
  launch = undefined;
  return data;
}
