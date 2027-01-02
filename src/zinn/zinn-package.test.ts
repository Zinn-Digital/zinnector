// The thin `@zinn-digital/zinn` npm package (npm refuses the bare `zinn`):
// `npx @zinn-digital/zinn deploy` must run THIS version's `zinn` binary.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(import.meta.dirname, "../..");

describe("cli/scripts/zinn-package.mjs", () => {
  it("pins zinnector at exactly this version and launches a file zinnector ships", () => {
    const out = mkdtempSync(join(tmpdir(), "zinn-pkg-"));
    const written = execFileSync(
      "node",
      [join(cli, "scripts/zinn-package.mjs"), out, "--no-pack"],
      { encoding: "utf8" },
    ).trim();
    expect(written).toBe(out);
    const parent = JSON.parse(readFileSync(join(cli, "package.json"), "utf8")) as {
      version: string;
      bin: Record<string, string>;
      files: string[];
    };
    const pkg = JSON.parse(readFileSync(join(out, "package.json"), "utf8")) as {
      name: string;
      version: string;
      bin: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(pkg.name).toBe("@zinn-digital/zinn"); // npm refuses the bare `zinn`
    expect(pkg.version).toBe(parent.version);
    expect(pkg.dependencies).toEqual({ zinnector: parent.version }); // exact, never a range
    expect(pkg.bin).toEqual({ zinn: "./zinn.js" });
    const launcher = readFileSync(join(out, "zinn.js"), "utf8");
    const target = /import "zinnector\/(.+)";/.exec(launcher)?.[1];
    expect(target).toBe(parent.bin["zinn"]?.replace(/^\.\//, ""));
    expect(parent.files).toContain(target);
    expect(launcher.startsWith("#!/usr/bin/env node\n")).toBe(true);
    // Starts a second node: the default 5 s would measure box load.
  }, 60_000);
});
