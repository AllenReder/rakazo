// Keep the signed launch out of router state, monitoring, attribution and subsequent URLs.
let launch: URL | undefined;
if (location.pathname === "/telegram") {
  launch = new URL(location.href);
  history.replaceState(history.state, "", launch.pathname);
}
if ("TelegramWebviewProxy" in window) document.documentElement.dataset.telegram = "true";

export function takeTelegramLaunch() {
  const data = launch;
  launch = undefined;
  return data;
}
