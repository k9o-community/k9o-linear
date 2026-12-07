/**
 * The manifest against the signer's own validator. The validator lives in the framework repository; point
 * K9O_MANIFEST_VALIDATOR at its `validate.ts` (the module that exports `validateManifest`) to run this. Without it the test is skipped.
 */
import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";

const path = process.env["K9O_MANIFEST_VALIDATOR"];
/** The settings that guard a control. `retention_days` is the one that widens what is kept. */
const PROTECTED = ["retention_days", "enabled_event_types", "outbound_api_rate_limit_per_minute", "catch_up_enabled", "catch_up_first_run_lookback_hours", "catch_up_max_pages_per_run", "catch_up_max_entities_per_run"] as const;
/** The overlap setting is not required to be protected; it stays as declared. */
const OTHERS = ["catch_up_overlap_minutes"] as const;

describe("manifest validates", () => {
  (path === undefined || path === "" ? test.skip : test)("validateManifest accepts the manifest and emits the protected flags", async () => {
    const v = (await import(path as string)) as { validateManifest: (m: unknown) => { ok: boolean; error?: unknown; value?: { requires?: unknown; install_config?: unknown } } };
    const r = v.validateManifest(manifest);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.value?.requires).toBeDefined();
    expect(r.value?.install_config).toBeDefined();
    const emitted = (r.value?.install_config ?? []) as Array<{ key: string; protected?: boolean }>;
    for (const k of PROTECTED) expect([k, emitted.find((c) => c.key === k)?.protected]).toEqual([k, true]);
    for (const k of OTHERS) expect([k, emitted.find((c) => c.key === k)?.protected === true]).toEqual([k, false]);
  });

  test("the settings that guard a control are protected, so a change needs a fresh step-up", () => {
    const by = Object.fromEntries((manifest.install_config ?? []).map((c) => [c.key, c]));
    for (const k of PROTECTED) expect([k, by[k]?.protected]).toEqual([k, true]);
    expect(Object.keys(by).sort()).toEqual([...PROTECTED, ...OTHERS].sort());
  });

  test("the retention setting keeps its bounds and is protected", () => {
    const r = (manifest.install_config ?? []).find((c) => c.key === "retention_days");
    expect(r).toMatchObject({ type: "integer", default: 90, min: 7, max: 365, protected: true });
  });

  test("the install settings avoid the words the validator reserves for destinations and credentials", () => {
    const re = /\b(urls?|uris?|hosts?|hostnames?|domains?|endpoints?|origins?|secrets?|tokens?|passwords?|credentials?|bearer)\b/i;
    for (const c of manifest.install_config ?? []) expect([c.key, re.test(`${c.key} ${c.label} ${c.description}`.replace(/_/g, " "))]).toEqual([c.key, false]);
  });

  test("the declared defaults are the spec's", () => {
    const by = Object.fromEntries((manifest.install_config ?? []).map((c) => [c.key, c]));
    expect(by["enabled_event_types"]?.default).toEqual(["Issue", "Project", "Comment"]);
    expect(by["outbound_api_rate_limit_per_minute"]).toMatchObject({ default: 60, min: 1, max: 100000, sentinels: [-1] });
  });

  test("the retired and unbuilt flags are not declared, and feature_flags is gone", () => {
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
    const keys = JSON.stringify(manifest.install_config ?? []);
    for (const k of ["graphql_passthrough_enabled", "graphql_max_complexity_per_query", "max_orgs_per_project", "backfill_max_issues_per_team", "cycle_lifecycle_subscription_enabled", "transparency_anchor_emit_enabled", "custody_mode_mandatory", "mc_outbound"]) expect(keys).not.toContain(k);
  });

  test("the scopes are exactly read, issues:create and comments:create", () => {
    expect(manifest.requires?.[0]?.oauth?.scopes).toEqual(["read", "issues:create", "comments:create"]);
  });

  test("the counter tables are declared, in the schema and in personal_data as holding none", () => {
    for (const t of ["linear_rate_counters", "linear_dropped_counts"]) {
      expect(manifest.schema?.tables).toContain(t);
      expect(manifest.personal_data?.find((p) => p.table === t)).toMatchObject({ no_personal_data: true });
    }
  });

  test("the listing is within 2048 characters and states what the connection can and cannot do in plain words", () => {
    const d = (manifest.listing as unknown as { description: string }).description;
    expect(d.length).toBeLessThanOrEqual(2048);
    expect(d).toContain("create issues and create comments");
    expect(d).toContain("cannot edit or delete anything in Linear");
    expect(d).not.toMatch(/audit/i);
  });
});

describe("manifest surfaces", () => {
  test("slug and webhook ingress", () => {
    expect(manifest.slug).toBe("linear");
    const m = manifest as unknown as { webhook_ingress?: Array<Record<string, unknown>>; hooks?: unknown };
    expect(m.hooks).toBeUndefined();
    expect(m.webhook_ingress).toHaveLength(1);
    const ing = m.webhook_ingress![0]!;
    expect(ing["path"]).toBe("/linear");
    expect(ing["signature_scheme"]).toBe("linear");
    expect(ing["signature_header"]).toBe("Linear-Signature");
    expect(ing["signing_secret_ref"]).toBe("kibo://webhook-secrets/linear");
    expect(ing["replay_protection_window_secs"]).toBeUndefined();
  });

  test("the console declares the install and state routes", () => {
    expect(manifest.surfaces?.console?.routes).toEqual(["/extensions-admin/linear/install", "/extensions-admin/linear/orgs/:org_id/state"]);
  });

  test("webhook permissions cover issue, comment and project events", () => {
    const q = manifest.permissions.find((p) => p.domain === "webhooks")?.qualifier as string[];
    for (const e of ["linear.issue.created", "linear.comment.created", "linear.project.created"]) expect(q).toContain(e);
  });

  test("the schema is five recorded tables and two counter tables", () => {
    expect(manifest.schema?.tables).toHaveLength(7);
    expect(manifest.schema?.tables).not.toContain("linear_teams");
  });
});
