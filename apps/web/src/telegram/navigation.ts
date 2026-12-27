const routeId = /^[A-Za-z0-9_-]{1,128}$/;

/** A widget may select a view. It must never supply a redirect, an RPC or an operation to perform. */
export function telegramDestination(botId: string, intent: string | null) {
  const base = `/app/${encodeURIComponent(botId)}`;
  const [view, id, ...extra] = (intent ?? "").split(":");
  if (id !== undefined && !routeId.test(id)) return base;
  if (view === "group" && id) {
    const group = `/app/g/${id}`;
    const [kind, item] = extra;
    if (!extra.length) return group;
    if (extra.length !== 2 || !item || !routeId.test(item)) return base;
    if (kind === "message") return `${group}?m=${item}`;
    if (kind === "page") return `${group}?page=${item}`;
    return base;
  }
  if (extra.length) return base;
  switch (view) {
    case "message":
      return id ? `${base}?m=${id}` : base;
    case "routine":
      return id ? `${base}?routine=${id}` : base;
    case "page":
      return id ? `${base}?page=${id}` : base;
    case "artifact":
      return id ? `/app/artifacts/${id}` : base;
    case "collections":
      return "/app/collections";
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
    case "inbox":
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
