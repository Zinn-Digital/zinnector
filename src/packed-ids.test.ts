// What npm serves carries none of our internal references: 0.1.11 published 183 tracker ids, and the
// first build of 0.1.12 still had 14 in code comments the bundler had kept.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(import.meta.dirname, "..");

/** The published files, from the real build script, packed as npm lays them out. */
function pack(planted = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "zinn-packed-"));
  const pkg = join(dir, "package");
  mkdirSync(pkg);
  execFileSync("node", ["build.mjs", `--outdir=${join(pkg, "dist")}`], { cwd: cli, stdio: "pipe" });
  for (const f of ["README.md", "LICENSE", "package.json"])
    copyFileSync(join(cli, f), join(pkg, f));
  if (planted) appendFileSync(join(pkg, "dist/zinn.js"), planted);
  execFileSync("tar", ["-czf", join(dir, "p.tgz"), "-C", dir, "package"]);
  return join(dir, "p.tgz");
}
const scan = (tarball: string) =>
  spawnSync("node", [join(cli, "scripts/packed-ids.mjs"), tarball], { encoding: "utf8" });

describe("the packed CLI", () => {
  it("carries no internal reference", () => {
    const r = scan(pack());
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("0 internal references in 5 packed files");
    expect(r.status).toBe(0);
  }, 60_000);

  it.each([
    "(P3-070)",
    "za-211",
    "W43-81:",
    "W40-DEVTOOL",
    "D22515",
    "docs/1481",
    "§2.24",
    "/home/zinn/V2",
  ])(
    "is refused when %s comes back",
    (id) => {
      const r = scan(pack(`\nconst x = "Apply it ${id} now";\n`));
      expect(r.stderr).toContain("package/dist/zinn.js");
      expect(r.status).toBe(1);
    },
    60_000,
  );
});
