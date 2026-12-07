/**
 * k9o-linear: every operation in openapi.yaml declares a valid, unique `x-k9o-method` ("<group>.<verb>").
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;
const FORBIDDEN = new Set(["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"]);

type Op = { route: string; operationId: string; method: string | undefined };

function readOperations(): Op[] {
  const text = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
  const ops: Op[] = [];
  let path = "";
  let current: Op | undefined;
  let inPaths = false;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inPaths = line.startsWith("paths:");
    if (!inPaths) continue;
    const p = /^ {2}(\/[^:]*):\s*$/.exec(line);
    if (p) {
      path = p[1]!;
      current = undefined;
      continue;
    }
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m && path !== "") {
      current = { route: `${m[1]!.toUpperCase()} ${path}`, operationId: "", method: undefined };
      ops.push(current);
      continue;
    }
    if (!current) continue;
    const id = /^ {6}operationId:\s*(\S+)\s*$/.exec(line);
    if (id) current.operationId = id[1]!;
    const x = /^ {6}x-k9o-method:\s*"?([^"\s]*)"?\s*$/.exec(line);
    if (x) current.method = x[1]!;
  }
  return ops;
}

describe("x-k9o-method: the handle method of every operation", () => {
  const ops = readOperations();

  test("the spec has operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares one", () => {
    expect(ops.filter((o) => o.method === undefined).map((o) => o.route)).toEqual([]);
  });

  test("each name is group.verb, camelCase, and not a JavaScript reserved name", () => {
    for (const o of ops) {
      const name = o.method ?? "";
      expect([o.route, NAME.test(name)]).toEqual([o.route, true]);
      for (const part of name.split(".")) expect([o.route, FORBIDDEN.has(part)]).toEqual([o.route, false]);
    }
  });

  test("no two operations share a name", () => {
    const names = ops.map((o) => o.method);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });
});
