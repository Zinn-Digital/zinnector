import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CACHE_DIR } from "../lib/config.js";
import { mountPlan } from "../lib/detect.js";
import { ZinnectorError } from "../lib/errors.js";
import { log, pc, spinner } from "../lib/ui.js";
import type {
  Runtime,
  RuntimeAvailability,
  RuntimeHandle,
  RuntimeProbe,
  StartOptions,
} from "./index.js";

/**
 * WordPress Playground — PHP compiled to WebAssembly, running inside Node.
 *
 * ⛔ It is fetched ON DEMAND rather than declared as a dependency, and that is
 * a measurement, not a preference: `@php-wasm` alone is 456 MB because it ships
 * every PHP build from 5.2 to 8.5, and the full install measured 574 MB. Making
 * that a dependency of `zinnector` would mean every user who only ever runs
 * `zinnector sites` downloads half a gigabyte of WebAssembly. So the CLI stays
 * small, and the first `zinnector dev` asks once.
 *
 * The version is PINNED. An unpinned runtime means two developers on the same
 * project can be running different PHP builds while both believe they are on
 * "the local runtime", which is the exact class of confusion pre-flight exists
 * to remove.
 */
const PLAYGROUND_VERSION = "3.1.51";
const PLAYGROUND_PKG = `@wp-playground/cli@${PLAYGROUND_VERSION}`;

const ROOT = join(CACHE_DIR, "runtimes", "playground", PLAYGROUND_VERSION);
const ENTRY = join(ROOT, "node_modules", "@wp-playground", "cli", "wp-playground.js");

/** Where the runtime keeps the WordPress install inside its virtual filesystem. */
export const PLAYGROUND_VFS_ROOT = "/wordpress";

/** PHP builds this runtime can actually produce. Its own `--php` choices. */
export const PLAYGROUND_PHP = ["8.5", "8.4", "8.3", "8.2", "8.1", "8.0", "7.4", "5.2"];

export class PlaygroundRuntime implements Runtime {
  readonly name = "playground" as const;
  readonly label = "WordPress Playground (WASM, no Docker)";

  async available(): Promise<RuntimeAvailability> {
    if (existsSync(ENTRY)) return { ok: true };
    return {
      ok: false,
      reason: `the playground runtime is not installed yet (${PLAYGROUND_VERSION})`,
      remedy: "zinnector dev --yes",
      installable: true,
    };
  }

  /**
   * Install the runtime into the CLI's own cache.
   *
   * `--prefix` keeps it out of the user's project: a `node_modules` appearing
   * next to a WordPress theme would end up in their repository and, worse,
   * inside the tree `push` measures and deploys.
   */
  async ensure(opts: { yes: boolean }): Promise<void> {
    if (existsSync(ENTRY)) return;

    if (!opts.yes && process.stdin.isTTY) {
      log.blank();
      log.info(pc.bold("the local playground needs its WordPress runtime"));
      log.blank();
      log.plain(`  ${pc.dim("package")}  ${PLAYGROUND_PKG}`);
      log.plain(`  ${pc.dim("size")}     ~570 MB, once — every PHP build from 5.2 to 8.5`);
      log.plain(`  ${pc.dim("into")}     ${ROOT}`);
      log.plain(`  ${pc.dim("needs")}    nothing else. No Docker, no MAMP, no PHP on your PATH.`);
      log.blank();
      const ok = await confirm("install it now?");
      if (!ok) {
        throw new ZinnectorError({
          message: "the local playground runtime was not installed",
          detail:
            "Nothing was downloaded. You can install it later, or use the Docker runtime instead if you already have Docker running.",
          remedy: "zinnector dev --runtime docker",
        });
      }
    }

    mkdirSync(ROOT, { recursive: true });
    const spin = spinner(`downloading the WordPress runtime (~570 MB, once)`);
    const code = await run(
      "npm",
      [
        "install",
        PLAYGROUND_PKG,
        "--prefix",
        ROOT,
        "--no-audit",
        "--no-fund",
        "--no-package-lock",
        "--loglevel",
        "error",
      ],
      { cwd: ROOT },
    );
    if (code !== 0 || !existsSync(ENTRY)) {
      spin.fail("the runtime could not be installed");
      throw new ZinnectorError({
        message: "the local playground runtime could not be installed",
        detail: `npm exited ${code}. This is almost always a network or registry-proxy problem rather than anything about your project.`,
        remedy: `npm install ${PLAYGROUND_PKG} --prefix ${ROOT}`,
      });
    }
    spin.succeed("WordPress runtime installed");
  }

  async start(opts: StartOptions): Promise<RuntimeHandle> {
    await this.ensure({ yes: true });
    const args = this.args(opts);
    const child = spawn(process.execPath, [ENTRY, ...args], {
      cwd: opts.dir,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const url = `http://127.0.0.1:${opts.port}`;
    let settled = false;

    await new Promise<void>((resolveReady, rejectReady) => {
      const onLine = (line: string) => {
        if (opts.verbose) log.dim(`  ${line}`);
        if (/Ready!|running on http/i.test(line) && !settled) {
          settled = true;
          resolveReady();
        }
      };
      pipeLines(child, onLine);
      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          rejectReady(
            new ZinnectorError({
              message: "the local playground exited before it was ready",
              detail: `The runtime stopped with code ${code}. Re-run with --verbose to see its own output.`,
              remedy: "zinnector dev --verbose",
            }),
          );
        }
      });
      // Booting downloads WordPress on first use; 5 minutes is generous rather
      // than optimistic, and a timeout here reports honestly instead of hanging.
      setTimeout(() => {
        if (!settled) {
          settled = true;
          rejectReady(
            new ZinnectorError({
              message: "the local playground did not become ready in time",
              detail: "It did not report a listening server within 5 minutes.",
              remedy: "zinnector dev --verbose",
            }),
          );
        }
      }, 300_000).unref?.();
    });

    return {
      url,
      loginHint: opts.login ? `${url}/wp-admin  (already signed in)` : `${url}/wp-admin`,
      wait: () => new Promise<number>((r) => child.once("exit", (code) => r(code ?? 0))),
      stop: async () => {
        child.kill("SIGTERM");
      },
    };
  }

  /**
   * Boot, read what the runtime says about itself, stop.
   *
   * The version and extension list are taken from the runtime's OWN banner, not
   * from our `--php` argument. Those are different quantities (CLAUDE.md §2.54):
   * what we asked for is a request, what it printed is what is running, and
   * pre-flight is only worth anything if it compares the second one.
   */
  async probe(opts: Omit<StartOptions, "login" | "verbose">): Promise<RuntimeProbe> {
    await this.ensure({ yes: true });
    const args = this.args({ ...opts, login: false, verbose: false });
    const child = spawn(process.execPath, [ENTRY, ...args], {
      cwd: opts.dir,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const result: RuntimeProbe = {
      php: null,
      extensions: [],
      extensionsKnown: false,
      wordpress: null,
    };

    await new Promise<void>((done) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        child.kill("SIGTERM");
        done();
      };
      pipeLines(child, (line) => {
        const banner = /PHP\s+(\d+\.\d+(?:\.\d+)?)\s+WordPress\s+(\S+)/i.exec(line);
        if (banner) {
          result.php = banner[1] ?? null;
          const wp = banner[2] ?? null;
          // "latest" is not a version. Reporting it as one would make the
          // WordPress comparison silently meaningless.
          result.wordpress = wp && /^\d/.test(wp) ? wp : null;
        }
        const ext = /^\s*Extensions\s+(.+?)\s*$/i.exec(line);
        if (ext && ext[1]) {
          result.extensions = ext[1]
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          result.extensionsKnown = true;
        }
        if (/Ready!|running on http/i.test(line)) finish();
      });
      child.once("exit", finish);
      setTimeout(finish, 300_000).unref?.();
    });

    return result;
  }

  private args(opts: StartOptions): string[] {
    const args = [
      "server",
      "--port",
      String(opts.port),
      "--php",
      opts.php,
      "--wp",
      opts.wordpress,
      "--verbosity",
      opts.verbose ? "debug" : "normal",
    ];

    // ⛔ Explicit mounts, never `--auto-mount` on the project root. Measured:
    // auto-mount on a directory that merely CONTAINS `wp-content` mounted
    // NOTHING, while the runtime still printed "Ready!" and WordPress still
    // served 200 — so the tool reported success and served none of the user's
    // code. `mountPlan()` carries the reasoning and the second trap.
    for (const m of mountPlan(opts.dir)) {
      args.push("--mount", `${m.host}:${PLAYGROUND_VFS_ROOT}${m.vfs ? "/" + m.vfs : ""}`);
    }
    if (opts.login) args.push("--login");
    return args;
  }
}

/** Split a child's stdout+stderr into lines and hand each to `onLine`. */
function pipeLines(child: ReturnType<typeof spawn>, onLine: (line: string) => void): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    createInterface({ input: stream }).on("line", onLine);
  }
}

/** On Windows, npm and other Node-shipped tools are `.cmd` shims. */
function winExecutable(cmd: string): string {
  if (process.platform !== "win32") return cmd;
  return cmd === "npm" || cmd === "npx" || cmd === "pnpm" ? `${cmd}.cmd` : cmd;
}

function run(cmd: string, args: string[], opts: { cwd?: string } = {}): Promise<number> {
  return new Promise((resolveCode) => {
    // ⛔ Never `shell: true`. It propagates the current shell's settings and
    // variables into the child, and the only reason it was tempting is that on
    // Windows `npm` is a `.cmd` shim that a bare `spawn` cannot resolve. Naming
    // the shim explicitly solves that without a shell.
    const child = spawn(winExecutable(cmd), args, {
      cwd: opts.cwd,
      stdio: ["ignore", "ignore", "pipe"],
      shell: false,
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.once("error", () => resolveCode(127));
    child.once("exit", (code) => {
      if (code !== 0 && stderr.trim() && process.env["ZINNECTOR_DEBUG"]) {
        log.dim(stderr.trim());
      }
      resolveCode(code ?? 1);
    });
  });
}

async function confirm(question: string): Promise<boolean> {
  process.stderr.write(`  ${pc.bold(question)} ${pc.dim("[Y/n]")} `);
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const answer = await new Promise<string>((r) => rl.once("line", r));
  rl.close();
  const a = answer.trim().toLowerCase();
  return a === "" || a === "y" || a === "yes";
}

export { PLAYGROUND_VERSION, ROOT as PLAYGROUND_ROOT };
