import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

// Claim words the packaged function does not back, plus words public copy must not use.
const REMOVED_CLAIMS = [
  "Pathmaker", "Scout", "Anchor-class", "bidirectional", "later release", "dev-workflow", "issue/project management integration", "Stack-SDK",
];
const BANNED = ["not served", "this release", "declared and not", "not in this", "arrives later", "coming soon", "product", "honest", "W" + "2", "W" + "6", "§", "ce" + "ment", "SM/" + "PM", "broad" + "cast"];

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const openapi = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
const listing = manifest.listing as unknown as { tagline?: string; description?: string; keywords?: string[]; categories_secondary?: string[]; documentation_url?: string };

const freeText: Record<string, string> = {
  "manifest.description": manifest.description,
  "listing.tagline": listing.tagline ?? "",
  "listing.description": listing.description ?? "",
  "listing.keywords": (listing.keywords ?? []).join(" "),
  "listing.categories": (listing.categories_secondary ?? []).join(" "),
  "install_config": (manifest.install_config ?? []).map((c) => `${c.label} ${c.description}`).join("\n"),
  "external_endpoints": (manifest.external_endpoints ?? []).map((e) => (e as { description?: string }).description ?? "").join("\n"),
  "package.description": pkg.description,
  "openapi.yaml": openapi,
};

describe("public listing states only what the extension serves", () => {
  test("tagline is at most 64 characters", () => {
    expect((listing.tagline ?? "x".repeat(999)).length).toBeLessThanOrEqual(64);
  });

  test("the listing uses the current field name and not the retired one", () => {
    expect(Object.keys(listing)).not.toContain("long_description");
    expect(listing.description?.length ?? 0).toBeGreaterThan(0);
  });

  test("documentation_url is the docs folder of the repository named by the manifest slug", () => {
    expect(listing.documentation_url).toBe(`https://github.com/k9o-community/k9o-${manifest.slug}/docs/`);
  });

  for (const [where, text] of Object.entries(freeText)) {
    test(`${where}: no removed claim and no banned word`, () => {
      const lower = text.toLowerCase();
      for (const w of [...REMOVED_CLAIMS, ...BANNED]) expect([w, new RegExp(`(?<![\\w-])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(lower)]).toEqual([w, false]);
    });
  }

  test("the listing long text carries no status wording: no 'not served', 'this release', 'later release', 'coming soon' and no 'yet' as a word", () => {
    const lower = (listing.description ?? "").toLowerCase();
    for (const w of ["not served", "this release", "later release", "coming soon"]) expect([w, lower.includes(w)]).toEqual([w, false]);
    expect(/\byet\b/.test(lower)).toBe(false);
  });

  test("every openapi operation is served: none says that no handler is registered", () => {
    expect(openapi).not.toContain("No handler is registered");
    const blocks = openapi.split(/\n(?=  \/)/).slice(1);
    expect(blocks.length).toBeGreaterThan(2);
  });

  test("the listing is at most 2048 characters and does not claim an audit", () => {
    expect((listing.description ?? "").length).toBeLessThanOrEqual(2048);
    for (const t of Object.values(freeText)) expect(/\baudit(ed|s|ing)?\b/i.test(t)).toBe(false);
  });
});
