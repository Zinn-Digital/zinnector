import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The grep gate for CVE-2024-27980.
 *
 * ⛔⛔ 0.1.1 crashed on the owner's Windows PC with `spawn EINVAL` because one function
 * spawned `npm.cmd` by name. No test could see it: the suite runs on Linux, where the
 * same call works. So this file reads the SOURCE and refuses two patterns outright, in
 * every file the package ships or runs:
 *
 *   1. a `.cmd` / `.bat` file name in a string — a shim cannot be spawned without a
 *      shell, and the fix is never to spawn one (run the tool's JavaScript entry under a
 *      node binary instead — `runtime/node.ts`);
 *   2. `shell: true` — it hands every argument to `cmd.exe` for re-parsing, so a path
 *      with a space or a `&` in it is no longer one argument.
 *
 * Comments are stripped before scanning, because the files that FIX this defect are the
 * ones that name it in prose. A gate that fails on its own documentation gets deleted.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE = join(HERE, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|mjs|js)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(full);
  }
  return out;
}

/** Everything that is not a comment. Good enough for these patterns; not a parser. */
export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\"'`])\/\/.*$/gm, "$1");
}

const CMD_SHIM = /["'`][^"'`\n]*\.(cmd|bat)["'`]|`\$\{[^}]*\}\.(cmd|bat)`/i;
const SHELL_TRUE = /shell\s*:\s*true/;

describe("spawn hygiene — no .cmd shim, no shell", () => {
  const files = [...walk(join(PACKAGE, "src")), ...walk(join(PACKAGE, "scripts"))];

  it("scans a real population of files", () => {
    // §2.44 — a scanner pointed at an empty directory passes everything.
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith("playground.ts"))).toBe(true);
    expect(files.some((f) => f.endsWith("mutation-audit.mjs"))).toBe(true);
  });

  it("the detector fires on the exact code that shipped in 0.1.1 (positive control)", () => {
    const shipped = 'return cmd === "npm" || cmd === "npx" ? `${cmd}.cmd` : cmd;';
    expect(CMD_SHIM.test(stripComments(shipped))).toBe(true);
    expect(
      CMD_SHIM.test(stripComments('const npx = process.platform === "win32" ? "npx.cmd" : "npx";')),
    ).toBe(true);
    expect(SHELL_TRUE.test(stripComments("spawn(cmd, args, { shell: true })"))).toBe(true);
  });

  it("the detector ignores the same words in a comment (so the fix may document the bug)", () => {
    expect(CMD_SHIM.test(stripComments('// never spawn "npm.cmd" here\nconst x = 1;'))).toBe(false);
    expect(
      SHELL_TRUE.test(
        stripComments("/* shell: true is forbidden */ spawn(a, b, { shell: false })"),
      ),
    ).toBe(false);
  });

  it("no shipped file spawns a .cmd or .bat", () => {
    const offenders = files.filter((f) => CMD_SHIM.test(stripComments(readFileSync(f, "utf8"))));
    expect(offenders.map((f) => f.slice(PACKAGE.length + 1))).toEqual([]);
  });

  it("no shipped file passes shell: true", () => {
    const offenders = files.filter((f) => SHELL_TRUE.test(stripComments(readFileSync(f, "utf8"))));
    expect(offenders.map((f) => f.slice(PACKAGE.length + 1))).toEqual([]);
  });
});
