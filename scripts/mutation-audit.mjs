#!/usr/bin/env node
/**
 * Mutation audit for the Zinnector CLI.
 *
 * This is mandatory rather than optional: green tests prove a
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
 *   4. It leaves a WITNESS on disk for as long as a mutant is applied, and
 *      refuses to start while it finds one. A `finally` does not run
 *      when a signal arrives while the process is blocked in `spawnSync`, and
 *      what it leaves behind is by construction the most dangerous residue a
 *      tool can leave: a PLAUSIBLE edit — these mutants are written to look like
 *      changes a future commit might make by accident — sitting in a working
 *      tree the author already expects to be dirty. Measured on 2026-09-06: the
 *      engine twin of this harness was stopped and left `apikeys.manage` inside
 *      the per-site role ladder, and `kill` had already reported it gone.
 */

import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @type {{name: string, file: string, find: string, replace: string}[]} */
const MUTANTS = [
  // ── Device sign-in and pull planning ────────────────────────────
  {
    name: "pollForToken keeps polling on access_denied",
    file: "src/lib/oidc.ts",
    find: 'if (body.error === "authorization_pending") continue;',
    replace:
      'if (body.error === "authorization_pending" || body.error === "access_denied") continue;',
  },
  {
    name: "slow_down does not back off",
    file: "src/lib/oidc.ts",
    find: "      interval += 5;",
    replace: "      interval += 0;",
  },
  {
    name: "refresh drops the old refresh token when not rotated",
    file: "src/lib/oidc.ts",
    find: "refresh_token: body.refresh_token ?? opts.refreshToken,",
    replace: "refresh_token: body.refresh_token,",
  },
  {
    name: "pkce challenge is the verifier itself (plain)",
    file: "src/lib/oidc.ts",
    find: 'const challenge = createHash("sha256").update(verifier).digest("base64url");',
    replace: "const challenge = verifier;",
  },
  {
    name: "chooseSeam picks git whenever a repo is connected",
    file: "src/lib/pullplan.ts",
    find: "  if (!repo.localCloneMatches) {",
    replace: "  if (false) {",
  },
  {
    name: "planArchive takes wp-config.php by default",
    file: "src/lib/pullplan.ts",
    find: 'if (rel === "wp-config.php" && !opts.liveConfig) {',
    replace: "if (false) {",
  },
  {
    name: "planArchive takes the database dump",
    file: "src/lib/pullplan.ts",
    find: "    if (!entry.startsWith(docroot)) {",
    replace: "    if (false) {",
  },
  {
    name: "pickBackup ignores restorable",
    file: "src/lib/pullplan.ts",
    find: ".filter((r) => r.restorable && r.finished_at)",
    replace: ".filter((r) => r.finished_at)",
  },
  {
    name: "pickBackup ignores the age window",
    file: "src/lib/pullplan.ts",
    find: "return ageHours <= opts.maxAgeHours ? newest : null;",
    replace: "return newest;",
  },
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
  // ── The Windows runtime crash (0.1.1 → 0.1.2) ──────────────────────────────
  {
    name: "toolchain: every Node treated as able to run the runtime (Node 26 → node-gyp → 'install Visual Studio')",
    file: "src/runtime/node.ts",
    find: `  return !NODE_ABIS_WITH_RUNTIME_PREBUILTS.has(abi);`,
    replace: `  return false;`,
  },
  {
    name: "toolchain: the Windows npm entry looked for under lib/ as on Unix",
    file: "src/runtime/node.ts",
    find: `    return [win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js")];`,
    replace: `    return [win32.join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js")];`,
  },
  {
    name: "toolchain: the Windows download asked for as a .tar.gz that nodejs.org does not publish",
    file: "src/runtime/node.ts",
    find: `      file: \`\${dir}.zip\`,`,
    replace: `      file: \`\${dir}.tar.gz\`,`,
  },
  {
    name: "toolchain: the newest release of the WRONG major picked from the index",
    file: "src/runtime/node.ts",
    find: `    if (entry.version.startsWith(\`v\${major}.\`)) return entry.version;`,
    replace: `    if (entry.version.startsWith(\`v\${major + 1}.\`)) return entry.version;`,
  },
  {
    name: "docs table: the escape character itself left unescaped (CodeQL's finding)",
    file: "scripts/command-reference.mjs",
    // ⛔⛔ `String(s).` is load-bearing, not decoration. This entry read
    // `    .replace(…)` — a four-space-indented continuation line — from the day it was
    // written, and `cell` has ALWAYS been one line, so the mutant NEVER applied. It was
    // written from the shape its author pictured rather than from the file, which is
    // how one intention gets written three times: the mutant, the code and the comment
    // all agreed with each other and none of them with the source.
    find: `String(s).replace(/\\\\/g, "\\\\\\\\")`,
    replace: `String(s).replace(/\\\\/g, "\\\\")`,
  },
  {
    name: "installer: npm spawned by name again (spawn EINVAL on Windows — the 0.1.1 crash)",
    file: "src/runtime/playground.ts",
    find: `    file: toolchain.node,
    args: [
      toolchain.npmCli,`,
    replace: `    file: "npm",
    args: [`,
  },
];

// The output and the exit of the LAST run, for a red baseline only: without it the audit can say
// that the suite went red but not which test (0.1.24, 2 Jan 2027: one red baseline, no name).
const lastRun = {
  file: join(mkdtempSync(join(tmpdir(), "zinn-audit-")), "last-run.log"),
  exit: "",
};

function printLastRun() {
  const text = readFileSync(lastRun.file, "utf8");
  console.error(`\nThat run ended with ${lastRun.exit}. Its output (${lastRun.file}):\n`);
  console.error(text.length > 20_000 ? `...\n${text.slice(-20_000)}` : text);
}

function runTests() {
  // The verdict is the exit code only. A transcript can be partial, buffered or truncated; the
  // exit status of the process cannot.
  // ⛔ Never `shell: true`, and never `npx` either: on Windows `npx` is a `.cmd`
  // shim, and since CVE-2024-27980 a `.cmd` cannot be spawned without a shell at
  // all (`spawn EINVAL`). This file used to name `npx.cmd` here — the same defect
  // 0.1.1 shipped to the owner's PC. The runner is a JavaScript file, so the node
  // that is already running this script runs it, identically on every platform.
  const vitest = join(ROOT, "node_modules", "vitest", "vitest.mjs");
  const out = openSync(lastRun.file, "w");
  let res;
  try {
    res = spawnSync(process.execPath, [vitest, "run", "--reporter=dot"], {
      cwd: ROOT,
      stdio: ["ignore", out, out],
      shell: false,
    });
  } finally {
    closeSync(out);
  }
  lastRun.exit = res.error
    ? `no start: ${res.error.message}`
    : res.signal
      ? `signal ${res.signal}`
      : `exit code ${res.status}`;
  return res.status === 0;
}

const originals = new Map();
for (const m of MUTANTS) {
  if (!originals.has(m.file)) {
    originals.set(m.file, readFileSync(join(ROOT, m.file), "utf8"));
  }
}

/**
 * The witness — written BEFORE the first mutated byte, removed only after the restore has
 * been verified byte-for-byte. It carries the original contents, so a later run can put the
 * tree back rather than merely telling somebody that it is broken.
 */
const WITNESS = join(ROOT, ".mutation-audit-active.json");

function armWitness(file, name, original) {
  writeFileSync(
    WITNESS,
    JSON.stringify({ file, mutant: name, startedAt: new Date().toISOString(), original }),
  );
}

function disarmWitness(file, original) {
  // ⛔ Verified, not assumed: the point of the witness is that a restore may not have
  // happened, so clearing it on faith would re-create the hazard one level up.
  if (readFileSync(join(ROOT, file), "utf8") !== original) return false;
  rmSync(WITNESS, { force: true });
  return true;
}

/** Put the tree back from a witness left by an interrupted run, and say what was found. */
function recoverFromWitness() {
  if (!existsSync(WITNESS)) return;
  const held = JSON.parse(readFileSync(WITNESS, "utf8"));
  const path = join(ROOT, held.file);
  const now = readFileSync(path, "utf8");
  if (now === held.original) {
    console.error(
      `\nA previous run left a witness for "${held.mutant}" but ${held.file} is already clean — clearing it.`,
    );
    rmSync(WITNESS, { force: true });
    return;
  }
  writeFileSync(path, held.original);
  console.error(
    `\n⛔ A PREVIOUS RUN WAS INTERRUPTED WITH A MUTANT APPLIED.\n` +
      `   file:   ${held.file}\n   mutant: ${held.mutant}\n   started: ${held.startedAt}\n` +
      `   It has been restored from the witness. Re-run when you have confirmed the tree.\n`,
  );
  rmSync(WITNESS, { force: true });
  if (!process.argv.includes("--self-test")) process.exit(2);
}

function restoreAll() {
  for (const [file, contents] of originals) {
    writeFileSync(join(ROOT, file), contents);
  }
  rmSync(WITNESS, { force: true });
}

let killed = 0;
let survived = 0;
const problems = [];

/**
 * Prove the recovery can actually fire — on a scratch file, never on a source one.
 *
 * ⛔⛤ **The first demonstration of this fix pointed a hand-written witness at
 * `src/lib/pullplan.ts` and truncated it to one line**, on a branch where that file was
 * still untracked, so `git checkout --` could not put it back. The repair for "an
 * interrupted audit clobbers a real file" clobbered a real file (the repair is
 * drawn from the same well as the defect, committed while thinking about nothing else).
 * A control that can only be demonstrated destructively will be demonstrated destructively.
 */
function selfTest() {
  const scratch = ".mutation-audit-selftest.tmp";
  const path = join(ROOT, scratch);
  const good = "the original contents\n";
  writeFileSync(path, good);
  armWitness(scratch, "self-test", good);
  writeFileSync(path, "a mutant nobody wants\n");

  try {
    recoverFromWitness();
  } catch {
    /* recoverFromWitness exits; under the self-test we only care about the effect */
  }
  // ⛔ Declared HERE rather than initialised to `false` above: the initialiser was dead —
  // every path overwrites it before it is read — and `no-useless-assignment` refuses a
  // value nothing can observe. Assigning it once, where it is computed, says the same
  // thing without a stale initial value a reader has to check is unreachable.
  const restored = readFileSync(path, "utf8") === good;
  const witnessGone = !existsSync(WITNESS);
  rmSync(path, { force: true });
  rmSync(WITNESS, { force: true });

  // ⭐ Both directions: it must restore, AND it must clear the witness. A recovery that
  // leaves the witness behind refuses every later run of a healthy tree.
  console.log(`self-test: mutant restored from witness  ${restored ? "yes" : "NO"}`);
  console.log(`self-test: witness cleared afterwards    ${witnessGone ? "yes" : "NO"}`);
  process.exit(restored && witnessGone ? 0 : 1);
}

if (process.argv.includes("--self-test")) selfTest();

// ⛔ Before anything else, including the baseline: a tree holding a leftover mutant would
// make the baseline red and send the author hunting a defect that is this harness's residue.
recoverFromWitness();

// A signal that arrives between the write and the restore is the case a `finally` misses.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    restoreAll();
    console.error(`\n${signal}: restored every mutated file before exiting.`);
    process.exit(130);
  });
}

try {
  process.stdout.write("baseline… ");
  if (!runTests()) {
    console.error(
      "\nREFUSING TO RUN: the suite is already red, so every mutant would report KILLED for the wrong reason.",
    );
    printLastRun();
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

    armWitness(m.file, m.name, original);
    writeFileSync(path, original.replace(m.find, m.replace));
    const passed = runTests();
    writeFileSync(path, original);
    if (!disarmWitness(m.file, original)) {
      console.error(
        `\nRESTORE FAILED for ${m.file} after mutant ${i + 1}. The witness is kept at ${WITNESS}.`,
      );
      process.exit(2);
    }

    // Re-assert the baseline: if a restore ever goes wrong, every later verdict
    // becomes a false KILLED and the audit silently stops measuring anything.
    if (!runTests()) {
      console.error(
        `\nBASELINE BROKEN after mutant ${i + 1}. Restoring and stopping — later verdicts would be meaningless.`,
      );
      printLastRun();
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

rmSync(dirname(lastRun.file), { recursive: true, force: true });
console.log(`\n${killed}/${killed + survived} mutants killed`);
if (problems.length > 0) {
  console.log("\nNot killed:");
  for (const p of problems) console.log(`  - ${p.name}  (${p.reason})`);
  process.exit(1);
}
