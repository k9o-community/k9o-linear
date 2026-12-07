/**
 * Console host bridge for the Linear iframe.
 *
 * The Console frames this page and speaks `k9o:*` messages (k9o-console ExtensionIframeHost.tsx):
 *   host -> iframe  k9o:host:context      project, org, theme, route               (answered with k9o:ext:ack; re-sent when the route changes)
 *   host -> iframe  host.theme.update     { tokens, theme }                        (sent after the ack and on every toggle)
 *   host -> iframe  k9o:host:api-response answer to an api-request, matched by requestId
 *   iframe -> host  k9o:ext:api-request   a call to this extension's own API, made by the Console as the operator
 *   iframe -> host  k9o:ext:toast | k9o:ext:navigate
 *
 * The iframe holds no token and no gateway address. The Console's origin is pinned from the first context message that
 * comes from the parent window, nothing is ever posted to "*", and a reply is accepted only from that parent and origin.
 */

export type HostContext = {
  orgSlug?: string;
  projectSlug?: string;
  theme?: "light" | "dark";
  /** The tail after /extensions/<slug>/ ("" for the root). Absent when the Console does not send it. */
  route?: string;
};

export type ToastKind = "success" | "error" | "info";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly context: unknown;
  constructor(code: string, message: string, status = 0, context?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.context = context;
  }
}

export type ApiResult<T> = { status: number; data: T };

export type Host = {
  whenReady(): Promise<HostContext>;
  /** The current route from the host context; "" until one is sent or when the Console sends none. */
  getRoute(): string;
  /** Calls `cb` with the new route whenever a later context message changes it. Returns an unsubscribe. */
  onRoute(cb: (route: string) => void): () => void;
  api<T = unknown>(method: "GET" | "POST", path: string, body?: unknown): Promise<ApiResult<T>>;
  toast(kind: ToastKind, message: string): void;
  dispose(): void;
};

const API_TIMEOUT_MS = 15_000;

/** Writes the Console's resolved token map onto :root and follows light/dark. */
export function applyTheme(root: HTMLElement, payload: { tokens?: Record<string, string>; theme?: string } | undefined): void {
  if (!payload) return;
  for (const [name, value] of Object.entries(payload.tokens ?? {})) {
    if (name.startsWith("--") && typeof value === "string") root.style.setProperty(name, value);
  }
  if (payload.theme === "dark") root.classList.add("dark");
  else if (payload.theme === "light") root.classList.remove("dark");
}

type Pending = { resolve: (v: ApiResult<unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export function createHost(win: Window = window): Host {
  const pending = new Map<string, Pending>();
  let hostOrigin = "";
  let ctx: HostContext = {};
  let route = "";
  const routeListeners = new Set<(route: string) => void>();
  let resolveReady!: (c: HostContext) => void;
  const ready = new Promise<HostContext>((r) => (resolveReady = r));

  const onMessage = (e: MessageEvent): void => {
    if (e.source !== win.parent) return;
    const m = e.data as { type?: unknown; payload?: unknown } | null;
    if (m === null || typeof m !== "object" || typeof m.type !== "string") return;

    if (m.type === "k9o:host:context") {
      if (hostOrigin !== "" && e.origin !== hostOrigin) return;
      hostOrigin = e.origin;
      ctx = (m.payload ?? {}) as HostContext;
      const nextRoute = typeof ctx.route === "string" ? ctx.route : "";
      ctx = { ...ctx, route: nextRoute };
      if (ctx.theme) applyTheme(win.document.documentElement, { theme: ctx.theme });
      win.parent.postMessage({ type: "k9o:ext:ack" }, hostOrigin);
      resolveReady(ctx);
      if (nextRoute !== route) {
        route = nextRoute;
        for (const cb of [...routeListeners]) cb(route);
      }
      return;
    }
    if (hostOrigin === "" || e.origin !== hostOrigin) return;

    if (m.type === "host.theme.update") {
      applyTheme(win.document.documentElement, m.payload as { tokens?: Record<string, string>; theme?: string });
    } else if (m.type === "k9o:host:theme") {
      applyTheme(win.document.documentElement, m.payload as { theme?: string });
    } else if (m.type === "k9o:host:api-response") {
      const p = m.payload as Record<string, unknown> | null;
      if (p === null || typeof p !== "object" || typeof p["requestId"] !== "string") return;
      const entry = pending.get(p["requestId"]);
      if (!entry) return;
      pending.delete(p["requestId"]);
      clearTimeout(entry.timer);
      const status = typeof p["status"] === "number" ? p["status"] : 0;
      if (p["ok"] === true) {
        entry.resolve({ status, data: p["data"] });
      } else {
        const err = (p["error"] ?? {}) as Record<string, unknown>;
        entry.reject(new ApiError(
          typeof err["code"] === "string" ? err["code"] : "API_ERROR",
          typeof err["message"] === "string" ? err["message"] : `The request failed (${status}).`,
          status,
          err["context"],
        ));
      }
    }
  };
  win.addEventListener("message", onMessage);

  return {
    whenReady: () => ready,
    getRoute: () => route,
    onRoute(cb) {
      routeListeners.add(cb);
      return () => void routeListeners.delete(cb);
    },
    api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<ApiResult<T>> {
      return new Promise((resolve, reject) => {
        if (hostOrigin === "") {
          reject(new ApiError("API_NO_HOST", "The Console has not answered yet."));
          return;
        }
        const requestId = `linear-api_${crypto.randomUUID()}`;
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new ApiError("API_TIMEOUT", `The Console did not answer within ${API_TIMEOUT_MS / 1000} s.`));
        }, API_TIMEOUT_MS);
        pending.set(requestId, { resolve: resolve as Pending["resolve"], reject, timer });
        win.parent.postMessage(
          { type: "k9o:ext:api-request", payload: { requestId, method, path, ...(body !== undefined ? { body } : {}) } },
          hostOrigin,
        );
      });
    },
    toast(kind, message) {
      if (hostOrigin !== "") win.parent.postMessage({ type: "k9o:ext:toast", payload: { kind, message } }, hostOrigin);
    },
    dispose() {
      win.removeEventListener("message", onMessage);
      routeListeners.clear();
      for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new ApiError("API_DISPOSED", "The page was closed.")); pending.delete(id); }
    },
  };
}
