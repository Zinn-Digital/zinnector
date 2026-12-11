import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CACHE_DIR } from "../lib/config.js";
import { mountPlan } from "../lib/detect.js";
import { ZinnectorError } from "../lib/errors.js";
import { log, pc, spinner } from "../lib/ui.js";
import { resolveToolchain, toolchainNote, type NodeToolchain } from "./node.js";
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

  /**
   * Say, out loud, that this runtime does not import `database.sql`.
   *
   * ⛔⛔ **The silence was the defect, not the limitation.** `zinnector pull` now writes the
   * site's database to the project root and prints *"zinnector dev imports database.sql on
   * first start"* — which is true of the Docker runtime and false of this one, and
   * `playground` is the DEFAULT `zinnector clone` writes into every new project file. A
   * developer would therefore pull a site, start it, see an empty WordPress, and have no way
   * to tell a runtime that cannot import from a pull that did not work. Two words of output
   * turn a puzzle into a choice.
   *
   * ⚠️ **Scoped to what this repository knows.** The claim made is about OUR code — the
   * database import is implemented in the Docker runtime's WP-CLI container and nowhere
   * else — and not about what WordPress Playground could be made to do. A sentence
   * asserting a vendor's capability is a sentence nobody here re-measures (§2.2).
   */
  private sayTheDumpIsNotImported(dir: string): void {
    if (!existsSync(join(dir, "database.sql"))) return;
    log.warn("database.sql is here, and this runtime does not import it");
    log.dim("  The database import runs through WP-CLI on the Docker runtime.");
    log.dim("  Run it with the site's own content:  zinnector dev --runtime docker");
  }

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
  async ensure(opts: { yes: boolean; reset?: boolean }): Promise<void> {
    if (opts.reset) {
      // ⛔ The whole runtime directory, not only node_modules: a runtime that installed
      // but will not boot is indistinguishable from a healthy one by any `existsSync`,
      // so the user gets a switch that starts again from nothing.
      rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    }
    if (existsSync(ENTRY)) return;

    if (!opts.yes && process.stdin.isTTY) {
      const note = toolchainNote();
      log.blank();
      log.info(pc.bold("the local playground needs its WordPress runtime"));
      log.blank();
      log.plain(`  ${pc.dim("package")}  ${PLAYGROUND_PKG}`);
      log.plain(`  ${pc.dim("size")}     ~570 MB, once — every PHP build from 5.2 to 8.5`);
      log.plain(`  ${pc.dim("into")}     ${ROOT}`);
      log.plain(
        `  ${pc.dim("needs")}    ${note ?? "nothing else. No Docker, no MAMP, no PHP on your PATH."}`,
      );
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

    // ⛔ A previous install that died half way — a killed terminal, a failed native
    // build, an EPERM on Windows while npm was cleaning up — leaves a node_modules that
    // looks like a runtime and is not. npm does not repair a broken tree in place, so
    // start it from nothing (§2.44: "the directory exists" is not "the runtime works").
    rmSync(join(ROOT, "node_modules"), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 250,
    });
    mkdirSync(ROOT, { recursive: true });

    const spin = spinner("preparing the WordPress runtime");
    const toolchain = await resolveToolchain({ onProgress: (line) => spin.update(line) });
    spin.update("downloading the WordPress runtime (~570 MB, once)");
    const invocation = installInvocation(toolchain);
    const result = await run(invocation.file, invocation.args, { cwd: ROOT });
    if (result.code !== 0 || !existsSync(ENTRY)) {
      spin.fail("the runtime could not be installed");
      const tail = result.stderr.trim().split("\n").slice(-6).join("\n");
      throw new ZinnectorError({
        message: "the local playground runtime could not be installed",
        detail:
          (result.error ? `${result.error}. ` : `npm exited ${result.code}. `) +
          (tail ? `npm said:\n${tail}\n` : "") +
          `It ran under ${toolchain.managed ? "the runtime's own" : "your"} Node ${toolchain.version}.`,
        remedy: `"${toolchain.node}" "${toolchain.npmCli}" install ${PLAYGROUND_PKG} --prefix "${ROOT}"`,
      });
    }
    spin.succeed(
      `WordPress runtime installed${toolchain.managed ? ` (runs on Node ${toolchain.version})` : ""}`,
    );
  }

  async start(opts: StartOptions): Promise<RuntimeHandle> {
    await this.ensure({ yes: true });
    this.sayTheDumpIsNotImported(opts.dir);
    const args = this.args(opts);
    const toolchain = await resolveToolchain();
    const child = spawn(toolchain.node, [ENTRY, ...args], {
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
    const toolchain = await resolveToolchain();
    const child = spawn(toolchain.node, [ENTRY, ...args], {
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
        // ⛔ W43-81 (D25919): with `--wp latest` (the scaffold's default) the banner says
        // "WordPress latest", which is correctly refused as a version above — and nothing else
        // was read, so `dev --once` printed "wordpress not reported" and `check` could never
        // compare WordPress for any project that had not pinned a version. The runtime names
        // the release it resolved on the next lines; that is the version actually running.
        const resolved = /wordpress-(\d+\.\d+(?:\.\d+)?)\.zip/i.exec(line);
        if (resolved && !result.wordpress) result.wordpress = resolved[1] ?? null;
        if (/Ready!|running on http/i.test(line)) {
          const url = /(https?:\/\/[^\s)]+)/.exec(line)?.[1];
          if (!result.wordpress && url) {
            void readGenerator(url).then((v) => {
              result.wordpress = v;
              finish();
            });
            return;
          }
          finish();
        }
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

/**
 * The WordPress version a running site reports about itself, from its feed's `<generator>`.
 * Only asked when the runtime's own output did not name one; `null` rather than a guess.
 */
export async function readGenerator(baseUrl: string): Promise<string | null> {
  try {
    const res = await fetch(new URL("/?feed=rss2", baseUrl), {
      signal: AbortSignal.timeout(15_000),
      redirect: "follow",
    });
    const body = await res.text();
    return (
      /<generator>https?:\/\/wordpress\.org\/\?v=(\d[\d.]*)<\/generator>/i.exec(body)?.[1] ?? null
    );
  } catch {
    return null;
  }
}

/** Split a child's stdout+stderr into lines and hand each to `onLine`. */
function pipeLines(child: ReturnType<typeof spawn>, onLine: (line: string) => void): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    createInterface({ input: stream }).on("line", onLine);
  }
}

/**
 * The exact process that installs the runtime: a node binary running npm's own
 * JavaScript entry. Pure, and exported so a test can assert the SHAPE — which is the
 * only way the Windows failure can be tested from a machine that is not Windows.
 *
 * ⛔⛔ NEVER `npm`, NEVER `npm.cmd`, NEVER `shell: true`. `npm` is not an executable on
 * Windows (it is a `.cmd` shim), a `.cmd` cannot be spawned without a shell since
 * CVE-2024-27980 (`spawn EINVAL` — the owner's own crash on 0.1.1), and a shell
 * re-parses every argument, so a cache path with a space in it stops being one
 * argument. `node npm-cli.js` is the same on every platform. See runtime/node.ts.
 */
export function installInvocation(toolchain: NodeToolchain): { file: string; args: string[] } {
  return {
    file: toolchain.node,
    args: [
      toolchain.npmCli,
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
  };
}

interface RunResult {
  code: number;
  stderr: string;
  /** Set when the process could not be started at all (ENOENT, EACCES, EINVAL). */
  error?: string;
}

function run(file: string, args: string[], opts: { cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolveResult) => {
    // ⛔ Never `shell: true` — see installInvocation(). `file` is always a real binary.
    const child = spawn(file, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "ignore", "pipe"],
      shell: false,
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.once("error", (err) => resolveResult({ code: 127, stderr, error: err.message }));
    child.once("exit", (code) => {
      if (code !== 0 && stderr.trim() && process.env["ZINNECTOR_DEBUG"]) {
        log.dim(stderr.trim());
      }
      resolveResult({ code: code ?? 1, stderr });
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
