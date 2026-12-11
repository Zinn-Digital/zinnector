import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OPERATIONS } from "./operations.js";

// P4-171: the CLI called GET /v1/sites/{id}/hosting for weeks after the spec removed it, inside
// Promise.allSettled, so the facet silently vanished. Every `/v1/...` path literal in cli/src must
// match a path of a spec operation (OPERATIONS is generated from openapi.yaml and checked fresh).
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "generated" ? [] : files(p);
    return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

const norm = (p: string) => p.replace(/\$\{[^}]*\}|\{[^}]*\}/g, "{}").replace(/\/+$/, "");

/** Path literals in source: "/v1/..." in quotes or template strings, `${x}` kept as a parameter. */
export function literalPaths(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/[`"'](\/v1\/[A-Za-z0-9_\-/{}$.]*)/g)) out.push(m[1]!);
  return out;
}

describe("CLI path literals against the spec", () => {
  const known = new Set(OPERATIONS.map((o) => norm(o.path)));

  it("finds a dead path in a seeded source", () => {
    const seeded = "api.get(`/v1/sites/${site.id}/hosting`)";
    const dead = literalPaths(seeded).filter((p) => !known.has(norm(p)));
    expect(dead).toEqual(["/v1/sites/${site.id}/hosting"]);
  });

  it("every /v1 path the CLI calls exists in the spec", () => {
    const dead: string[] = [];
    for (const f of files(SRC))
      for (const p of literalPaths(readFileSync(f, "utf8")))
        if (!known.has(norm(p))) dead.push(`${f.slice(SRC.length)}: ${p}`);
    expect(dead).toEqual([]);
  });
});
