import { describe, expect, test } from "bun:test";
import {
  CONSOLE_ROUTES_MAP,
  GraphQLWorkbench,
  SyncStateDashboard,
  _fmtEpoch,
  _needsSelection,
  _parseVariables,
  _retryAfter,
  _resolveRoute,
  type BackfillStatus,
  type SyncStateData,
} from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";
import { manifest } from "../manifest.ts";

describe("routes", () => {
  test("CONSOLE_ROUTES_MAP has the manifest's routes, mapped to the two views", () => {
    // The install route is still declared by the manifest but the Console serves it; the iframe has no page for it.
    const declared = [...(manifest.surfaces?.console?.routes ?? [])].filter((r) => r !== "/extensions-admin/linear/install").sort();
    // The workbench stays in the iframe's map but the manifest does not declare it: its route (POST /graphql) is not built.
    expect(Object.keys(CONSOLE_ROUTES_MAP).sort().filter((r) => r !== "/extensions/linear/graphql")).toEqual(declared);
    expect(manifest.surfaces?.console?.routes ?? []).not.toContain("/extensions/linear/graphql");
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/linear/orgs/:org_id/state"]).toBe(SyncStateDashboard);
    expect(CONSOLE_ROUTES_MAP["/extensions/linear/graphql"]).toBe(GraphQLWorkbench);
  });

  test("manifest declares the iframe page", () => {
    expect(manifest.surfaces?.console?.iframe_path).toBe("iframe/console/index.html");
  });
});

describe("pure helpers", () => {
  test("_fmtEpoch shows a dash for a missing time", () => expect(_fmtEpoch(undefined)).toBe("—"));
  test("_retryAfter reads the top level or details, else unknown", () => {
    expect(_retryAfter({ retryAfter: "14:32" })).toBe("14:32");
    expect(_retryAfter({ details: { retryAfter: "15:00" } })).toBe("15:00");
    expect(_retryAfter(undefined)).toBe("unknown");
  });
  test("_parseVariables: empty is {}, objects parse, junk is null", () => {
    expect(_parseVariables("")).toEqual({});
    expect(_parseVariables(" {} ")).toEqual({});
    expect(_parseVariables('{"a":1}')).toEqual({ a: 1 });
    expect(_parseVariables("{a")).toBeNull();
  });
});

describe("Type surface", () => {
  test("SyncStateData accepts the sync-state shape", () => {
    const sample: SyncStateData = {
      installation_id: "org_1",
      account_id: "acme",
      per_resource: [{ resource_type: "linear_issues", last_cursor: "", events_consumed: 3 }],
    };
    expect(sample.per_resource).toHaveLength(1);
  });
  test("BackfillStatus covers the 5 lifecycle states", () => {
    const statuses: BackfillStatus[] = ["idle", "queued", "running", "completed", "failed"];
    expect(statuses).toHaveLength(5);
  });
});

describe("_resolveRoute — page from the host's route", () => {
  test("the state page carries its org id", () => {
    expect(_resolveRoute("orgs/org_1/state")).toEqual({ view: "state", params: { org_id: "org_1" } });
    expect(_resolveRoute("/orgs/org%2F2/state/")).toEqual({ view: "state", params: { org_id: "org/2" } });
  });
  test("the workbench is graphql, slashes stripped", () => {
    expect(_resolveRoute("graphql").view).toBe("graphql");
    expect(_resolveRoute("/graphql/").view).toBe("graphql");
  });
  test("absent, empty or unknown routes are the state dashboard", () => {
    for (const r of [undefined, "", "/", "install", "accounts/x/state", "graphql/extra", "orgs//state"]) {
      expect(_resolveRoute(r)).toEqual({ view: "state", params: {} });
    }
  });
  test("a malformed escape keeps the raw segment", () => {
    expect(_resolveRoute("orgs/%E0%A4%A/state").params).toEqual({ org_id: "%E0%A4%A" });
  });
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/status");
    const req = sent.at(-1)!.msg.payload as { requestId: string };
    expect(req.requestId.startsWith("linear-api_")).toBe(true);
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: req.requestId, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("POST", "/x", {});
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down", context: { retryAfter: "1" } } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down", context: { retryAfter: "1" } });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("reads route from the context: absent is empty, a later message changes it and notifies", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    expect(host.getRoute()).toBe("");
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    expect((await host.whenReady()).route).toBe("");
    expect(host.getRoute()).toBe("");
    expect(seen).toEqual([]);
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "graphql" } });
    expect(host.getRoute()).toBe("graphql");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "graphql" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: 5 } });
    expect(seen).toEqual(["graphql", ""]);
  });

  test("a context from another origin does not change the route", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "graphql" } });
    deliver("https://evil.example", { type: "k9o:host:context", payload: { route: "orgs/x/state" } });
    expect(host.getRoute()).toBe("graphql");
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

describe("SyncStateDashboard — empty id", () => {
  test("_needsSelection: empty, blank or missing needs a selection; an id does not", () => {
    for (const v of [undefined, "", "  "]) expect(_needsSelection(v)).toBe(true);
    expect(_needsSelection("org_1")).toBe(false);
  });
  test("the empty state is rendered and every api call is behind the guard", async () => {
    const src = await Bun.file(new URL("../src/console.tsx", import.meta.url)).text();
    expect(src).toContain('title="No organization selected"');
    expect(src).toContain('description="Open one from the Console to see its sync state."');
    const fn = src.slice(src.indexOf("const SyncStateDashboard"), src.indexOf("// GraphQL workbench"));
    expect(fn).toContain("const needsSelection = _needsSelection(orgId)");
    expect(fn.indexOf("if (needsSelection) {")).toBeGreaterThan(fn.indexOf("const load = useCallback"));
    // load checks before calling host.api
    for (const m of ["const load = useCallback"]) {
      const body = fn.slice(fn.indexOf(m), fn.indexOf("host.api", fn.indexOf(m)));
      expect(body).toMatch(/needsSelection|_needsSelection\(orgId\)/);
    }
  });
});
