import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, posix, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { CACHE_DIR } from "../lib/config.js";
import { ZinnectorError } from "../lib/errors.js";

/**
 * Which Node runs the WordPress runtime — and which npm installs it.
 *
 * Two facts about the outside world, both measured on 2026-09-06, decide everything
 * in this file. Neither is a preference.
 *
 * ⛔⛔ 1. A `.cmd` CANNOT BE SPAWNED ON WINDOWS WITHOUT A SHELL. Since Node's fix for
 *    CVE-2024-27980, `spawn("npm.cmd", …)` throws `spawn EINVAL` synchronously unless
 *    `shell: true` is passed — and the owner hit exactly that on his own PC, one second
 *    after accepting the runtime install prompt (0.1.1). `shell: true` is not the answer:
 *    it hands every argument to `cmd.exe` for re-parsing, so a cache path with a space in
 *    it (`C:\Users\Neil Lock\…`) becomes two arguments and a `&` becomes a second
 *    command. So npm is never run as `npm`, `npm.cmd` or through a shell here. It is run
 *    the only way that is the same on every platform: a NODE BINARY executing npm's own
 *    JavaScript entry point, `npm-cli.js`, which ships beside every Node.
 *
 * ⛔⛔ 2. THE RUNTIME HAS A NATIVE MODULE WITH PREBUILT BINARIES FOR SOME NODES ONLY.
 *    `@php-wasm/node` depends on `fs-ext-extra-prebuilt`, whose `binaries/` directory
 *    carries `node-20.0.0` … `node-25.0.0` for every platform and NOTHING NEWER — measured
 *    on 2.2.7 (what the playground pins), on 2.2.13 (2026-08-22) and RE-MEASURED on **2.2.14,
 *    its latest on 2026-09-08** (W41-U), which still stops at 25. ⭐ Re-measuring is the
 *    instruction this note gives its reader, so it is what the note's own author owed it:
 *
 *        tar tzf fs-ext-extra-prebuilt-2.2.13.tgz | grep win32-x64
 *        … fs-ext-win32-x64-node-24.0.0.node
 *        … fs-ext-win32-x64-node-25.0.0.node        <- nothing for 26 (ABI 147)
 *
 *    On a Node without a prebuilt, its `install.js` falls back to `node-gyp`, which on a
 *    plain Windows box ends in *"You need to install Visual Studio"*. The owner's
 *    `winget install OpenJS.NodeJS` gave him Node 26, and that is the box every new
 *    Windows user has. So: if the Node running this CLI has no prebuilt, the runtime is
 *    installed and run under a Node that does — fetched once from nodejs.org into the
 *    CLI's own cache, verified against `SHASUMS256.txt`. The CLI itself keeps running on
 *    whatever Node the user has; only the WordPress runtime moves.
 *
 *    ⚠️ `NODE_ABIS_WITH_RUNTIME_PREBUILTS` is a MEASUREMENT with a date, not a policy.
 *    When the upstream package ships a `node-26.0.0` binary, add `147` here and the
 *    managed download stops being used on Node 26 without any other change. The command
 *    above is how to check; `process.versions.modules` is the number to compare.
 */

/** `process.versions.modules` values (NODE_MODULE_VERSION) that have a runtime prebuilt. */
export const NODE_ABIS_WITH_RUNTIME_PREBUILTS: ReadonlySet<number> = new Set([
  137, // Node 24 (LTS)
  141, // Node 25
]);

/** The line the managed download follows — the current LTS, and the one with prebuilts. */
export const MANAGED_NODE_MAJOR = 24;

const DIST = "https://nodejs.org/dist";

/** Where managed Nodes live. One directory per version, plus `current.json`. */
export const MANAGED_NODE_DIR = join(CACHE_DIR, "node");

export interface NodeToolchain {
  /** The node binary to `spawn`. Never a `.cmd`, never a shell. */
  node: string;
  /** npm's JavaScript entry point, run as `node npm-cli.js …`. */
  npmCli: string;
  /** True when this is a Node the CLI fetched, not the one the user installed. */
  managed: boolean;
  /** `v24.20.0`-style, for messages. */
  version: string;
}

/** Does the Node identified by `abi` need a managed runtime Node? Pure. */
export function needsManagedNode(abi: number = Number(process.versions.modules)): boolean {
  return !NODE_ABIS_WITH_RUNTIME_PREBUILTS.has(abi);
}

/**
 * Where `npm-cli.js` sits relative to a node binary, on each platform. Pure.
 *
 * The official installers, `winget`, `nvm-windows`, `fnm`, `volta`, Homebrew and the
 * nodejs.org tarballs all lay npm out this way. On Windows npm is unpacked beside
 * `node.exe`; on Unix it is under `lib/` beside `bin/`.
 */
export function npmCliCandidates(
  nodeBinary: string,
  platform: string = process.platform,
): string[] {
  if (platform === "win32") {
    const dir = win32.dirname(nodeBinary);
    return [win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js")];
  }
  const dir = posix.dirname(nodeBinary);
  return [
    posix.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    // A node binary living in its own prefix root rather than under bin/ (rare).
    posix.join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
}

/** The first candidate that exists, or null. */
export function npmCliFor(nodeBinary: string): string | null {
  for (const candidate of npmCliCandidates(nodeBinary)) {
    if (existsSync(candidate)) return candidate;
  }
  // Launched THROUGH npm (`npx zinnector`, `npm exec`) — npm tells us where it is.
  const viaEnv = process.env["npm_execpath"];
  if (viaEnv && /npm-cli\.js$/.test(viaEnv) && existsSync(viaEnv)) return viaEnv;
  return null;
}

export interface ManagedNodeAsset {
  /** e.g. `node-v24.20.0-win-x64.zip` */
  file: string;
  /** The directory the archive unpacks to, e.g. `node-v24.20.0-win-x64`. */
  dir: string;
  /** Path of the node binary inside `dir`. */
  node: string;
  /** Path of npm-cli.js inside `dir`. */
  npmCli: string;
}

/** The nodejs.org asset for a version on a platform. Pure; refuses what nodejs.org does not ship. */
export function managedNodeAsset(
  version: string,
  platform: string = process.platform,
  arch: string = process.arch,
): ManagedNodeAsset {
  const os =
    platform === "win32"
      ? "win"
      : platform === "darwin"
        ? "darwin"
        : platform === "linux"
          ? "linux"
          : null;
  const cpu = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  if (!os || !cpu) {
    throw new ZinnectorError({
      message: `no Node ${MANAGED_NODE_MAJOR} download exists for ${platform}-${arch}`,
      detail:
        "The WordPress runtime needs a Node with prebuilt native binaries, and nodejs.org does not publish one for this platform.",
      remedy: `install Node ${MANAGED_NODE_MAJOR} yourself and run zinnector with it: https://nodejs.org/en/download`,
    });
  }
  const dir = `node-${version}-${os}-${cpu}`;
  if (os === "win") {
    return {
      file: `${dir}.zip`,
      dir,
      node: win32.join(dir, "node.exe"),
      npmCli: win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    };
  }
  return {
    file: `${dir}.tar.gz`,
    dir,
    node: posix.join(dir, "bin", "node"),
    npmCli: posix.join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  };
}

/** From nodejs.org's `index.json` (newest first), the newest release on `major`. Pure. */
export function latestOnLine(
  index: { version: string }[],
  major: number = MANAGED_NODE_MAJOR,
): string | null {
  for (const entry of index) {
    if (entry.version.startsWith(`v${major}.`)) return entry.version;
  }
  return null;
}

/** The sha256 recorded for `file` in a `SHASUMS256.txt` body, or null. Pure. */
export function shasumFor(shasums: string, file: string): string | null {
  for (const line of shasums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === file && hash) return hash.toLowerCase();
  }
  return null;
}

interface CurrentJson {
  version: string;
  node: string;
  npmCli: string;
}

/**
 * The toolchain to install and run the WordPress runtime with.
 *
 * The user's own Node whenever it can run the runtime; otherwise a managed one,
 * fetched on first use. `onProgress` receives one-line status for a spinner.
 */
export async function resolveToolchain(
  opts: {
    onProgress?: (line: string) => void;
  } = {},
): Promise<NodeToolchain> {
  if (!needsManagedNode()) {
    const npmCli = npmCliFor(process.execPath);
    if (npmCli) {
      return {
        node: process.execPath,
        npmCli,
        managed: false,
        version: `v${process.versions.node}`,
      };
    }
    // Node without an npm beside it (a bare binary on PATH, a container image that
    // stripped it). A managed Node carries its own npm, so the download answers this too.
  }
  return ensureManagedNode(opts);
}

function readCurrent(): CurrentJson | null {
  try {
    const raw = JSON.parse(
      readFileSync(join(MANAGED_NODE_DIR, "current.json"), "utf8"),
    ) as Partial<CurrentJson>;
    if (raw.version && raw.node && raw.npmCli && existsSync(raw.node) && existsSync(raw.npmCli)) {
      return { version: raw.version, node: raw.node, npmCli: raw.npmCli };
    }
  } catch {
    // no managed node yet, or a broken record — both mean "install"
  }
  return null;
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

/**
 * Download, verify and unpack a Node on the managed line into the cache. Idempotent:
 * a verified, complete install is reused; a half-finished one is removed and redone.
 */
export async function ensureManagedNode(
  opts: {
    onProgress?: (line: string) => void;
  } = {},
): Promise<NodeToolchain> {
  const say = opts.onProgress ?? (() => {});
  const current = readCurrent();
  if (current) return { ...current, managed: true };

  mkdirSync(MANAGED_NODE_DIR, { recursive: true });

  let version: string | null;
  try {
    say(`finding the newest Node ${MANAGED_NODE_MAJOR} on nodejs.org`);
    const index = JSON.parse(await fetchText(`${DIST}/index.json`)) as { version: string }[];
    version = latestOnLine(index);
  } catch (err) {
    throw cannotFetch(err);
  }
  if (!version) {
    throw new ZinnectorError({
      message: `nodejs.org lists no Node ${MANAGED_NODE_MAJOR} release`,
      remedy: `install Node ${MANAGED_NODE_MAJOR} yourself and run zinnector with it: https://nodejs.org/en/download`,
    });
  }

  const asset = managedNodeAsset(version);
  const unpacked = join(MANAGED_NODE_DIR, asset.dir);
  const archive = join(MANAGED_NODE_DIR, asset.file);
  // A previous attempt that died mid-way leaves a directory that looks installed and is
  // not. Remove it rather than trusting it (§2.44 — "exists" is not "works").
  rmSync(unpacked, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  rmSync(archive, { force: true, maxRetries: 5, retryDelay: 250 });

  try {
    say(`downloading Node ${version} for the WordPress runtime (~30 MB, once)`);
    const res = await fetch(`${DIST}/${version}/${asset.file}`);
    if (!res.ok || !res.body) throw new Error(`${asset.file} answered ${res.status}`);
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(archive));

    say("verifying the download");
    const expected = shasumFor(await fetchText(`${DIST}/${version}/SHASUMS256.txt`), asset.file);
    const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (!expected || expected !== actual) {
      rmSync(archive, { force: true });
      throw new ZinnectorError({
        message: `the Node download did not match nodejs.org's checksum`,
        detail: `Expected ${expected ?? "(no entry in SHASUMS256.txt)"}, got ${actual}. Nothing was unpacked.`,
        remedy: "zinnector dev  (it will try again)",
      });
    }
  } catch (err) {
    if (err instanceof ZinnectorError) throw err;
    throw cannotFetch(err);
  }

  say("unpacking");
  // `tar` is a real executable on every platform we support — Windows 10 1803+ ships
  // bsdtar in System32 and it unpacks .zip — so this is a plain spawn, no shell.
  const code = await new Promise<number>((done) => {
    const child = spawn("tar", ["-xf", archive, "-C", MANAGED_NODE_DIR], {
      stdio: ["ignore", "ignore", "ignore"],
      shell: false,
    });
    child.once("error", () => done(127));
    child.once("exit", (c) => done(c ?? 1));
  });
  rmSync(archive, { force: true });

  const node = join(MANAGED_NODE_DIR, asset.node);
  const npmCli = join(MANAGED_NODE_DIR, asset.npmCli);
  if (code !== 0 || !existsSync(node) || !existsSync(npmCli)) {
    rmSync(unpacked, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    throw new ZinnectorError({
      message: "the Node download could not be unpacked",
      detail:
        code === 127
          ? "The `tar` command was not found. It ships with Windows 10 (1803+), macOS and every Linux distribution."
          : `tar exited ${code}, or the unpacked tree was missing node or npm.`,
      remedy: `install Node ${MANAGED_NODE_MAJOR} yourself and run zinnector with it: https://nodejs.org/en/download`,
    });
  }

  const record: CurrentJson = { version, node, npmCli };
  writeFileSync(join(MANAGED_NODE_DIR, "current.json"), JSON.stringify(record, null, 2) + "\n");
  return { ...record, managed: true };
}

function cannotFetch(err: unknown): ZinnectorError {
  return new ZinnectorError({
    message: `Node ${MANAGED_NODE_MAJOR} could not be downloaded from nodejs.org`,
    detail:
      `${err instanceof Error ? err.message : String(err)}. ` +
      `Your Node ${process.versions.node} cannot run the WordPress runtime's native module ` +
      `(no prebuilt binary for it yet), so zinnector fetches a Node ${MANAGED_NODE_MAJOR} for the runtime alone.`,
    remedy: `install Node ${MANAGED_NODE_MAJOR} LTS yourself and run zinnector with it: https://nodejs.org/en/download`,
  });
}

/** One line for the install prompt, so the user knows what is about to be fetched and why. */
export function toolchainNote(): string | null {
  if (!needsManagedNode()) return null;
  return (
    `a Node ${MANAGED_NODE_MAJOR} for the runtime (~30 MB, once) — your Node ${process.versions.node} ` +
    `has no prebuilt runtime binaries yet, so the runtime runs on its own Node`
  );
}
