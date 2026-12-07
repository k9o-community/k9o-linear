import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

describe("the public webhook URL", () => {
  const decl = (manifest as unknown as { webhook_ingress?: Array<{ path: string }> }).webhook_ingress ?? [];

  test("one webhook_ingress path, declared as /linear exactly (one URL form across the catalogue), never /webhook", () => {
    expect(decl.map((w) => w.path)).toEqual(["/linear"]);
    expect(decl[0]!.path).not.toBe("/webhook");
  });

  test("function/main.ts registers the handler on the declared path", () => {
    const fn = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8");
    expect(fn).toContain(`webhookIngress.handle("${decl[0]!.path}"`);
    expect(fn).not.toContain('webhookIngress.handle("/webhook"');
  });
});
