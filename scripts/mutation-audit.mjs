#!/usr/bin/env node
/**
 * Mutation audit for the Zinnector CLI.
 *
 * CLAUDE.md §5 makes this mandatory rather than optional: green tests prove a
 * line RAN, only a killed mutant proves an assertion DEPENDS on it. Every
 * mutant below is a plausible edit — the kind a future change might make by
 * accident — aimed at the logic pre-flight actually turns on.
 *
 * Three things this harness does deliberately, each one paid for elsewhere on
 * this estate:
 *
 *   1. It reads the test runner's EXIT CODE, never its stdout. A partial log
 *      reads `Failed=0` and a harness that greps a transcript reports SURVIVED
 *      for mutants that were killed.
 *   2. It restores from an in-memory copy of the ORIGINAL bytes in a `finally`,
 *      and never with `git checkout --`, which would silently eat uncommitted
 *      work in the same directory.
 *   3. It RE-ASSERTS THE BASELINE between mutants. One bad restore otherwise
 *      makes every later verdict a false KILLED, and the audit would report
 *      perfect results while testing nothing.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @type {{name: string, file: string, find: string, replace: string}[]} */
const MUTANTS = [
  {
    name: "php mismatch: every gap graded high, losing the major/minor distinction",
    file: "src/preflight/compare.ts",
    find: `const severity: Severity = l.major !== s.major ? "high" : "medium";`,
    replace: `const severity: Severity = "high";`,
  },
  {
    name: "php mismatch: every gap graded medium",
    file: "src/preflight/compare.ts",
    find: `const severity: Severity = l.major !== s.major ? "high" : "medium";`,
    replace: `const severity: Severity = "medium";`,
  },
  {
    name: "version compare: minor number ignored",
    file: "src/preflight/compare.ts",
    find: `  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;`,
    replace: `  if (false) return a.minor < b.minor ? -1 : 1;`,
  },
  {
    name: "version compare: minors compared as strings",
    file: "src/preflight/compare.ts",
    find: `  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;`,
    replace: `  if (a.minor !== b.minor) return String(a.minor) < String(b.minor) ? -1 : 1;`,
  },
  {
    name: "parseVersion: absent minor defaults to 1 instead of 0",
    file: "src/preflight/compare.ts",
    find: `    minor: m[2] === undefined ? 0 : Number(m[2]),`,
    replace: `    minor: m[2] === undefined ? 1 : Number(m[2]),`,
  },
  {
    name: "disk: free space ignores what is already used",
    file: "src/preflight/compare.ts",
    find: `  const freeMb = slot.diskLimitMb - usedMb;`,
    replace: `  const freeMb = slot.diskLimitMb;`,
  },
  {
    name: "disk: the over-capacity comparison is inverted",
    file: "src/preflight/compare.ts",
    find: `  if (needMb > freeMb) {`,
    replace: `  if (needMb < freeMb) {`,
  },
  {
    name: "disk: a missing figure reported as a pass rather than unknown",
    file: "src/preflight/compare.ts",
    find: `      severity: slot.diskUsedMb === null ? "unknown" : "pass",`,
    replace: `      severity: "pass",`,
  },
  {
    name: "inodes: the file-count check never fires",
    file: "src/preflight/compare.ts",
    find: `  if (local.files > free) {`,
    replace: `  if (false) {`,
  },
  {
    name: "inodes: a missing figure reported as a pass rather than unknown",
    file: "src/preflight/compare.ts",
    find: `      severity: slot.inodesUsed === null ? "unknown" : "pass",`,
    replace: `      severity: "pass",`,
  },
  {
    name: "php eol: the boundary version itself flagged as end of life",
    file: "src/preflight/compare.ts",
    find: `  if (compareMajorMinor(s, eol) < 0) {`,
    replace: `  if (compareMajorMinor(s, eol) <= 0) {`,
  },
  {
    name: "php switchable: an empty offer list treated as 'not offered' rather than unknown",
    file: "src/preflight/compare.ts",
    find: `  if (slot.phpAvailable.length === 0) {`,
    replace: `  if (false) {`,
  },
  {
    name: "deploy path: 'could not read' collapsed into 'no repository'",
    file: "src/preflight/compare.ts",
    find: `  if (slot.repoConnected === null) {`,
    replace: `  if (false) {`,
  },
  {
    name: "slot ready: unknown readiness treated as ready",
    file: "src/preflight/compare.ts",
    find: `  if (slot.ready === null) {`,
    replace: `  if (false) {`,
  },
  {
    name: "summarise: unknowns counted among the problems",
    file: "src/preflight/compare.ts",
    find: `    .filter((f) => f.severity !== "pass" && f.severity !== "unknown")`,
    replace: `    .filter((f) => f.severity !== "pass")`,
  },
  {
    name: "summarise: problems no longer sorted worst-first",
    file: "src/preflight/compare.ts",
    find: `    .sort((a, b) => RANK[b.severity] - RANK[a.severity]);`,
    replace: `    .sort((a, b) => RANK[a.severity] - RANK[b.severity]);`,
  },
  {
    name: "summarise: worst reports pass when something was unseen",
    file: "src/preflight/compare.ts",
    find: `  const worst = problems[0]?.severity ?? (unknown > 0 ? "unknown" : "pass");`,
    replace: `  const worst = problems[0]?.severity ?? "pass";`,
  },
  {
    name: "mounts: .gitkeep counted as content, so an empty themes/ shadows the runtime's",
    file: "src/lib/detect.ts",
    find: `      (f) => f !== ".gitkeep" && f !== ".gitignore" && f !== ".DS_Store",`,
    replace: `      () => true,`,
  },
  {
    name: "mounts: every wp-content subdirectory mounted whether or not it has content",
    file: "src/lib/detect.ts",
    find: `    if (hasRealContent(sub)) {`,
    replace: `    if (true) {`,
  },
  {
    name: "detect: a theme header no longer recognised",
    file: "src/lib/detect.ts",
    find: `  const themeHeader = readHeader(join(dir, "style.css"), "Theme Name");`,
    replace: `  const themeHeader = null;`,
  },
  {
    name: "git remote: the .git suffix is left on the repo name",
    file: "src/lib/git.ts",
    find: `  const cleaned = url.trim().replace(/\\.git$/, "");`,
    replace: `  const cleaned = url.trim();`,
  },
];

function runTests() {
  // Exit code only. A transcript can be partial, buffered or truncated; the
  // exit status of the process cannot.
  // ⛔ Never `shell: true` — it propagates the caller's shell settings into the
  // child. On Windows `npx` is a `.cmd` shim, which is the only reason a shell
  // was tempting; naming the shim resolves it without one.
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const res = spawnSync(npx, ["vitest", "run", "--reporter=dot"], {
    cwd: ROOT,
    stdio: "ignore",
    shell: false,
  });
  return res.status === 0;
}

const originals = new Map();
for (const m of MUTANTS) {
  if (!originals.has(m.file)) {
    originals.set(m.file, readFileSync(join(ROOT, m.file), "utf8"));
  }
}

function restoreAll() {
  for (const [file, contents] of originals) {
    writeFileSync(join(ROOT, file), contents);
  }
}

let killed = 0;
let survived = 0;
const problems = [];

try {
  process.stdout.write("baseline… ");
  if (!runTests()) {
    console.error(
      "\nREFUSING TO RUN: the suite is already red, so every mutant would report KILLED for the wrong reason.",
    );
    process.exit(2);
  }
  console.log("green\n");

  for (const [i, m] of MUTANTS.entries()) {
    const path = join(ROOT, m.file);
    const original = originals.get(m.file);

    if (!original.includes(m.find)) {
      // ⛔ A mutant that does not apply reports SURVIVED in a naive harness and
      // is indistinguishable from a real gap — an instrument failing open.
      console.log(`  ${String(i + 1).padStart(2)}. NOT APPLIED  ${m.name}`);
      problems.push({ ...m, reason: "pattern not found" });
      continue;
    }
    if (original.split(m.find).length - 1 !== 1) {
      console.log(`  ${String(i + 1).padStart(2)}. AMBIGUOUS    ${m.name}`);
      problems.push({ ...m, reason: "pattern matches more than once" });
      continue;
    }

    writeFileSync(path, original.replace(m.find, m.replace));
    const passed = runTests();
    writeFileSync(path, original);

    // Re-assert the baseline: if a restore ever goes wrong, every later verdict
    // becomes a false KILLED and the audit silently stops measuring anything.
    if (!runTests()) {
      console.error(
        `\nBASELINE BROKEN after mutant ${i + 1}. Restoring and stopping — later verdicts would be meaningless.`,
      );
      restoreAll();
      process.exit(2);
    }

    if (passed) {
      survived += 1;
      console.log(`  ${String(i + 1).padStart(2)}. SURVIVED  ⛔  ${m.name}`);
      problems.push({ ...m, reason: "no test failed" });
    } else {
      killed += 1;
      console.log(`  ${String(i + 1).padStart(2)}. killed       ${m.name}`);
    }
  }
} finally {
  restoreAll();
}

console.log(`\n${killed}/${killed + survived} mutants killed`);
if (problems.length > 0) {
  console.log("\nNot killed:");
  for (const p of problems) console.log(`  - ${p.name}  (${p.reason})`);
  process.exit(1);
}
