import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "./version.js";

describe("VERSION", () => {
  it("matches package.json", () => {
    // The constant is declared rather than imported so the whole manifest does
    // not end up in the bundle. This is the gate that stops the two drifting —
    // a `--version` that disagrees with the registry is its own small lie.
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"),
    ) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it("is a plain semver", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
