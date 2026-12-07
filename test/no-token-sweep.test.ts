/**
 * The extension holds no credential: nothing under src/ or function/ may call the platform's key service (`kibo.`) or carry an
 * `Authorization` header, except the one in function/config-reader.ts: the platform's own per-dispatch token on the read of
 * this install's config route. The platform adds the Linear credential to each request (`credentials.send`).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";

function sources(dir: URL): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
    if (e.isDirectory()) out.push(...sources(u));
    else if (/\.(tsx?|json)$/.test(e.name)) out.push(u.pathname);
  }
  return out;
}

const SRC = sources(new URL("../src/", import.meta.url));
const FN = sources(new URL("../function/", import.meta.url));
/** Comments are stripped for the words that are fine to name in prose. */
const code = (f: string): string => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("no token code in src/ or function/", () => {
  test("the sweep reads files", () => {
    expect(SRC.length).toBeGreaterThan(5);
    expect(FN.length).toBeGreaterThan(2);
  });

  test("no file contains `kibo.`", () => {
    for (const f of [...SRC, ...FN]) expect([f, /kibo\./i.test(readFileSync(f, "utf8"))]).toEqual([f, false]);
  });

  test("src/ carries no Authorization header at all", () => {
    for (const f of SRC) expect([f, /(^|[^a-z_])authorization/i.test(code(f))]).toEqual([f, false]);
  });

  test("function/ carries exactly one Authorization header: the config read's, to the platform's config route", () => {
    for (const f of FN) {
      const n = (code(f).match(/authorization\s*:/gi) ?? []).length;
      expect([f, n]).toEqual([f, f.endsWith("/function/config-reader.ts") ? 1 : 0]);
    }
    const reader = readFileSync(new URL("../function/config-reader.ts", import.meta.url), "utf8");
    expect(reader).toContain("/extensions/${encodeURIComponent(client.extensionSlug)}/config`");
    expect((reader.match(/fetchFn\(/g) ?? []).length).toBe(1);
  });

  test("no file keeps a token cipher, a token field or an OAuth exchange", () => {
    for (const f of [...SRC, ...FN]) {
      const text = code(f);
      for (const w of ["TokenCipher", "getToken", "accessToken", "accessCt", "refreshCt", "exchangeCode", "refreshTokens", "decrypt", "resolveAccessToken"]) expect([f, w, text.includes(w)]).toEqual([f, w, false]);
    }
  });

  test("the retired token and update modules are gone", () => {
    for (const n of ["main.ts", "oauth.ts", "authorize-url.ts", "defaults.ts"]) expect(existsSync(new URL(`../src/${n}`, import.meta.url))).toBe(false);
  });

  test("the only mutation text is the two fixed documents of src/outbound.ts", () => {
    for (const f of [...SRC, ...FN]) {
      const text = code(f);
      const n = (text.match(/\bmutation\b/g) ?? []).length;
      // src/catchup.ts names the word only in the guard that refuses a document that is not a query.
      expect([f, n]).toEqual([f, f.endsWith("/src/outbound.ts") ? 2 : f.endsWith("/src/catchup.ts") ? 1 : 0]);
    }
    const out = readFileSync(new URL("../src/outbound.ts", import.meta.url), "utf8");
    expect([...out.matchAll(/"mutation (\w+)\(/g)].map((m) => m[1])).toEqual(["CreateIssue", "CreateComment"]);
    // The catch-up refuses any document that is not a query.
    expect(readFileSync(new URL("../src/catchup.ts", import.meta.url), "utf8")).toContain("assertQueryOnly");
  });

  test("the sweep catches what it names", () => {
    expect(/kibo\./i.test("await k9o.kibo.decrypt(x)")).toBe(true);
    expect(/authorization/i.test("{ Authorization: `Bearer ${t}` }")).toBe(true);
  });
});
