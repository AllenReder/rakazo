const routeId = /^[A-Za-z0-9_-]{1,128}$/;

/** A widget may select a view. It must never supply a redirect, an RPC or an operation to perform. */
export function telegramDestination(botId: string, intent: string | null) {
  const base = `/app/${encodeURIComponent(botId)}`;
  const [view, id, ...extra] = (intent ?? "").split(":");
  if (id !== undefined && (!routeId.test(id) || extra.length)) return base;
  switch (view) {
    case "group":
      return id ? `/app/g/${id}` : base;
    case "message":
      return id ? `${base}?m=${id}` : base;
    case "routine":
      return id ? `${base}?routine=${id}` : base;
    case "page":
      return id ? `${base}?page=${id}` : base;
    case "files":
      return "/app/artifacts";
    case "models":
    case "voice":
    case "memory":
    case "confirmations":
    case "vault":
      return `${base}?settings=${view}`;
    case "settings":
      return `${base}?settings=general`;
    case "skills":
    case "integrations":
      return `${base}?${view}`;
    case "computer":
    case "bot":
    case "routines":
    case "search":
    case "groups":
      return `${base}?view=${view}`;
    default:
      return base;
  }
}
