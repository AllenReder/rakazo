type Host = Window & {
  TelegramWebviewProxy?: { postEvent: (event: string, data: string) => void };
  external?: { notify?: (message: string) => void };
};

const host = window as Host;

export function post(event: string, data: Record<string, unknown> = {}) {
  if (host.TelegramWebviewProxy?.postEvent)
    host.TelegramWebviewProxy.postEvent(event, JSON.stringify(data));
  else if (document.documentElement.dataset.telegram)
    host.external?.notify?.(JSON.stringify({ eventType: event, eventData: data }));
  else return false;
  return true;
}

export function openTelegramLink(url: string) {
  const target = new URL(url);
  return (
    target.origin === "https://t.me" &&
    post("web_app_open_tg_link", { path_full: target.pathname + target.search })
  );
}
