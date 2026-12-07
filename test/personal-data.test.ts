/**
 * The manifest's `personal_data[]` against the manifest and the migrations (the gateway's
 * validatePersonalDataDeclaration and checkPersonalDataAgainstMigrations): one entry per schema table, every declared
 * column exists, every column of a covered type (json/jsonb, citext, email, phone, inet, cidr, macaddr, money) is declared
 * or reviewed, a `contact` subject is an email column. The DDL is read from migrations/*.up.sql.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

const SUBJECT_KINDS = ["end_user", "member", "contact", "external"];
const CLASSES = ["contact", "content", "identifier", "health", "financial"];
const COVERED = new Set(["json", "jsonb", "citext", "email", "email_address", "phone", "phone_number", "inet", "cidr", "macaddr", "money"]);
const TABLE_LEAD = /^(constraint|primary|unique|check|foreign|exclude|like)\b/i;

type Entry = {
  table?: string;
  no_personal_data?: boolean;
  subject_kind?: string;
  subject_column?: string;
  erase_route?: string;
  columns?: { name: string; class: string }[];
  reviewed_columns?: { name: string; reason: string }[];
};
const entries = ((manifest as unknown as { personal_data?: Entry[] }).personal_data ?? []) as Entry[];
const tables = (manifest.schema?.tables ?? []) as readonly string[];

function splitTop(body: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "", q: string | null = null;
  for (const ch of body) {
    if (q !== null) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim() !== "") out.push(cur);
  return out;
}

/** table -> column -> base type, after every migrations/*.up.sql in order. */
export function migrationTypes(dir = new URL("../migrations/", import.meta.url)): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  const typeOf = (rest: string): string => (/^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(rest)?.[1] ?? "").toLowerCase();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".up.sql")).sort()) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
    for (const raw of sql.split(";")) {
      const s = raw.trim();
      let m = /^create\s+table\s+(?:if\s+not\s+exists\s+)?(\w+)\s*\(([\s\S]*)\)$/i.exec(s);
      if (m) {
        const cols = new Map<string, string>();
        for (const el of splitTop(m[2]!)) {
          const t = el.trim();
          const c = /^(\w+)([\s\S]*)$/.exec(t);
          if (t !== "" && !TABLE_LEAD.test(t) && c) cols.set(c[1]!.toLowerCase(), typeOf(c[2]!));
        }
        out.set(m[1]!.toLowerCase(), cols);
        continue;
      }
      m = /^drop\s+table\s+(?:if\s+exists\s+)?(\w+)$/i.exec(s);
      if (m) { out.delete(m[1]!.toLowerCase()); continue; }
      m = /^alter\s+table\s+(\w+)\s+rename\s+to\s+(\w+)$/i.exec(s);
      if (m) { const c = out.get(m[1]!.toLowerCase()); if (c) { out.delete(m[1]!.toLowerCase()); out.set(m[2]!.toLowerCase(), c); } continue; }
      m = /^alter\s+table\s+(?:if\s+exists\s+)?(\w+)\s+([\s\S]*)$/i.exec(s);
      if (m) {
        const cols = out.get(m[1]!.toLowerCase());
        if (!cols) continue;
        for (const a of splitTop(m[2]!)) {
          const act = a.trim();
          const add = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(\w+)([\s\S]*)$/i.exec(act);
          if (add && !TABLE_LEAD.test(add[1]!)) { cols.set(add[1]!.toLowerCase(), typeOf(add[2]!)); continue; }
          const drop = /^drop\s+(?:column\s+)?(?:if\s+exists\s+)?(\w+)/i.exec(act);
          if (drop && drop[1]!.toLowerCase() !== "constraint") { cols.delete(drop[1]!.toLowerCase()); continue; }
          const ren = /^rename\s+(?:column\s+)?(\w+)\s+to\s+(\w+)/i.exec(act);
          if (ren) { const ty = cols.get(ren[1]!.toLowerCase()) ?? ""; cols.delete(ren[1]!.toLowerCase()); cols.set(ren[2]!.toLowerCase(), ty); }
        }
      }
    }
  }
  return out;
}

const ddl = migrationTypes();

describe("manifest.personal_data", () => {
  test("the DDL reader sees every schema table and no other", () => {
    expect([...ddl.keys()].sort()).toEqual([...tables].sort());
  });

  test("every table in schema.tables has exactly one entry, and every entry names a table in schema.tables", () => {
    expect(entries.length).toBeLessThanOrEqual(500);
    for (const e of entries) {
      expect(typeof e.table).toBe("string");
      expect(tables).toContain(e.table as string);
    }
    for (const t of tables) expect(entries.filter((e) => e.table === t).length).toBe(1);
    expect(entries.length).toBe(tables.length);
  });

  test("no_personal_data entries carry no subject kind, subject column or columns; the others carry a kind, columns and a subject column", () => {
    for (const e of entries) {
      if (e.no_personal_data === true) {
        expect(e.subject_kind).toBeUndefined();
        expect(e.subject_column).toBeUndefined();
        expect(e.columns).toBeUndefined();
        expect(e.erase_route).toBeUndefined();
      } else {
        expect(e.no_personal_data).toBeUndefined();
        expect(SUBJECT_KINDS).toContain(e.subject_kind as string);
        expect(e.subject_kind).not.toBe("external"); // no erase route exists in this extension
        expect(e.erase_route).toBeUndefined();
        expect((e.columns ?? []).length).toBeGreaterThan(0);
        expect(typeof e.subject_column).toBe("string");
        for (const c of e.columns ?? []) expect(CLASSES).toContain(c.class);
        expect(new Set((e.columns ?? []).map((c) => c.name)).size).toBe((e.columns ?? []).length);
      }
    }
  });

  test("every declared column and subject_column exists in that table's migration DDL", () => {
    for (const e of entries) {
      const cols = ddl.get(e.table as string);
      expect(cols).toBeDefined();
      const named = [...(e.subject_column !== undefined ? [e.subject_column] : []), ...(e.columns ?? []).map((c) => c.name)];
      for (const n of named) expect(`${e.table}.${n}:${cols!.has(n)}`).toBe(`${e.table}.${n}:true`);
    }
  });

  test("a subject_column is one of the declared columns", () => {
    for (const e of entries) if (e.subject_column !== undefined) expect((e.columns ?? []).map((c) => c.name)).toContain(e.subject_column);
  });

  test("every covered-type column is declared or reviewed with a reason, and every reviewed column is of a covered type", () => {
    for (const e of entries) {
      const cols = ddl.get(e.table as string)!;
      const listed = new Set((e.columns ?? []).map((c) => c.name));
      const reviewed = new Map((e.reviewed_columns ?? []).map((r) => [r.name, r.reason]));
      expect(reviewed.size).toBe((e.reviewed_columns ?? []).length);
      for (const [col, type] of cols) {
        if (COVERED.has(type)) expect(`${e.table}.${col}:${listed.has(col) || reviewed.has(col)}`).toBe(`${e.table}.${col}:true`);
      }
      for (const [name, reason] of reviewed) {
        expect(COVERED.has(cols.get(name) ?? "")).toBe(true);
        expect(listed.has(name)).toBe(false);
        expect(reason.length).toBeGreaterThan(0);
        expect(reason.length).toBeLessThanOrEqual(200);
      }
    }
  });

  test("a contact subject is an email column", () => {
    for (const e of entries) if (e.subject_kind === "contact") expect(e.subject_column).toMatch(/email/);
  });

  test("the manifest carries only the wire `feature_flags` and no `tables create` grant", () => {
    expect("featureFlags" in (manifest as object)).toBe(false);
    expect(manifest.permissions.some((p) => p.domain === "tables" && p.action === "create")).toBe(false);
  });

  test("no vendor id is a subject: no end_user kind, and every contact subject is an email column of the DDL", () => {
    for (const e of entries) {
      expect(e.subject_kind).not.toBe("end_user");
      if (e.subject_kind === "contact") expect(ddl.get(e.table as string)?.has(e.subject_column as string)).toBe(true);
    }
  });

  test("the migrations drop what the rulings removed: linear_sync_state and every Linear user id column", () => {
    expect(ddl.has("linear_sync_state")).toBe(false);
    for (const [table, cols] of ddl) for (const c of ["assignee_id", "creator_id", "lead_id", "user_id"]) expect([table, c, cols.has(c)]).toEqual([table, c, false]);
  });

  test("the people of an issue are one link table with an email per role, and reporter/creator/assignee erasure all hit it", () => {
    expect([...(ddl.get("linear_issue_people")?.keys() ?? [])].sort()).toEqual(["email", "issue_id", "organization_id", "role"]);
    const e = entries.find((x) => x.table === "linear_issue_people");
    expect([e?.subject_kind, e?.subject_column]).toEqual(["contact", "email"]);
  });

  test("every up migration has a down migration", () => {
    const names = readdirSync(new URL("../migrations/", import.meta.url));
    for (const n of names.filter((f) => f.endsWith(".up.sql"))) expect(names).toContain(n.replace(/\.up\.sql$/, ".down.sql"));
  });

  test("the external endpoints are the two scheduler-only routes, the operator status route and the two outbound routes", () => {
    const eps = (manifest as unknown as { external_endpoints?: Array<{ path: string; auth: string }> }).external_endpoints ?? [];
    expect(eps.map((e) => [e.path, e.auth])).toEqual([["/schedules/catch-up", "schedule"], ["/schedules/ledger-purge", "schedule"], ["/sync/status", "operator-jwt"], ["/issues", "operator-jwt"], ["/issues/:issue_id/comments", "operator-jwt"]]);
  });

  test("the manifest's runtime_api carries no prefix (the platform fixes the mount)", () => {
    const ra = (manifest.surfaces as unknown as { runtime_api?: Record<string, unknown> }).runtime_api;
    expect(ra).toBeDefined();
    expect(Object.keys(ra ?? {})).not.toContain("prefix");
    expect(JSON.stringify(ra)).not.toContain('"prefix"');
  });
});
