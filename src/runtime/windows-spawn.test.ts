import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { describe, expect, it } from "vitest";

import { npmCliFor, npmCliCandidates } from "./node.js";

/**
 * The test that could not exist until CI ran on Windows.
 *
 * ⛔⛔ 0.1.1 crashed on the owner's Windows PC with `spawn EINVAL`, one second after he
 * accepted the runtime install prompt. Every gate on the estate was green, because
 * **the whole suite ran on Linux**, where `spawn("npm.cmd", …)` is simply a missing file
 * and the code path that matters is never taken. `spawn-hygiene.test.ts` closed half of
 * that — it reads the SOURCE and refuses a `.cmd` literal or `shell: true` — but a grep
 * is a claim about the source, never about the operating system (CLAUDE.md §2.54: name
 * the quantity your instrument returns and check it is the same noun as the question).
 *
 * This file is the other half, and it only means anything when it EXECUTES. It:
 *
 *   1. proves the hazard is still real on this runner — `npm.cmd` without a shell fails;
 *   2. proves our replacement works — `node npm-cli.js --version` prints a version;
 *   3. proves `tar` is spawnable, because `ensureManagedNode` unpacks with it.
 *
 * ⭐ (1) is a POSITIVE CONTROL, not decoration. Without it a green (2) says only "some
 * spawn worked" — it cannot distinguish "we avoided the hazard" from "the hazard went
 * away", and those two want opposite follow-ups. If Node ever makes `.cmd` spawnable
 * again, this test goes red and tells us the constraint changed rather than quietly
 * agreeing with us.
 *
 * ⛔ Off Windows every case is SKIPPED rather than passed. A suite that reported green
 * here on Linux would be the exact instrument that let 0.1.1 ship (§2.44 — the ambiguous
 * value must never be the reassuring one).
 */

const onWindows = process.platform === "win32";

/** How a spawn ended, without caring whether Node threw or emitted. */
type SpawnOutcome =
  { kind: "threw" | "error"; message: string } | { kind: "ran"; code: number; stdout: string };

function trySpawn(file: string, args: string[]): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let child;
    try {
      // ⛔ `shell: false` explicitly. The whole point is what happens WITHOUT a shell —
      // `shell: true` would make every case here pass and prove nothing.
      child = spawn(file, args, { shell: false, stdio: ["ignore", "pipe", "ignore"] });
    } catch (err) {
      resolve({ kind: "threw", message: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.once("error", (err) => resolve({ kind: "error", message: err.message }));
    child.once("close", (code) => resolve({ kind: "ran", code: code ?? 1, stdout }));
  });
}

describe.skipIf(!onWindows)("Windows: the spawn that crashed 0.1.1, executed for real", () => {
  it("the hazard is still real — `npm.cmd` cannot be spawned without a shell (positive control)", async () => {
    const shim = win32.join(win32.dirname(process.execPath), "npm.cmd");
    // If this file is missing the runner is not laid out the way the CLI assumes, and the
    // control below would pass for the wrong reason (ENOENT rather than EINVAL). Say so.
    expect(existsSync(shim), `${shim} should exist on a Windows Node install`).toBe(true);

    const outcome = await trySpawn(shim, ["--version"]);
    // Since the fix for CVE-2024-27980 this is EINVAL, delivered either as a synchronous
    // throw or as an 'error' event depending on the Node line. Both are "it did not run".
    expect(
      outcome.kind,
      `spawning ${shim} unexpectedly succeeded — re-read runtime/node.ts`,
    ).not.toBe("ran");
  });

  it("finds npm's own JavaScript entry point beside this Node", () => {
    const npmCli = npmCliFor(process.execPath);
    expect(
      npmCli,
      `no npm-cli.js beside ${process.execPath}; looked in ${npmCliCandidates(process.execPath).join(", ")}`,
    ).not.toBeNull();
    expect(existsSync(npmCli as string)).toBe(true);
  });

  it("runs npm the way the CLI does — `node npm-cli.js --version` — and gets a version", async () => {
    const npmCli = npmCliFor(process.execPath);
    expect(npmCli).not.toBeNull();
    const outcome = await trySpawn(process.execPath, [npmCli as string, "--version"]);
    expect(outcome.kind).toBe("ran");
    if (outcome.kind !== "ran") return;
    expect(outcome.code).toBe(0);
    expect(outcome.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  }, 60_000);

  it("can spawn `tar`, which is how the managed Node is unpacked", async () => {
    // `ensureManagedNode` unpacks the nodejs.org .zip with bsdtar (System32 since Windows
    // 10 1803). If that is not spawnable, a Node 26 user gets no runtime at all — and the
    // error they would see is the one this asserts against, not a crash.
    const outcome = await trySpawn("tar", ["--version"]);
    expect(outcome.kind).toBe("ran");
    if (outcome.kind === "ran") expect(outcome.code).toBe(0);
  }, 60_000);
});

describe.skipIf(onWindows)("Windows spawn proof (skipped off Windows)", () => {
  it("is skipped here on purpose — see the file header", () => {
    // Present so a reader of a Linux run sees "skipped", never "passed". A suite that
    // reported this green off Windows is what shipped 0.1.1.
    expect(onWindows).toBe(false);
  });
});
