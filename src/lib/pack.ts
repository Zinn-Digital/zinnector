import { lstatSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { git } from "./git.js";

/**
 * Pack a local folder for `zinnector apps deploy .` (owner idea 1, 2026-12-23): a `.tar.gz` the
 * engine's build unpacks into its source folder (docs/254 §apps, engine
 * `containers/source_upload.py`).
 *
 * What goes in: in a git working copy, exactly what git would commit (`git ls-files` tracked +
 * untracked-not-ignored, so `.gitignore` is honoured); elsewhere every file under the folder
 * minus {@link SKIP_DIRS}. Either way {@link isSecretFile} (`.env`, `.env.local`, ...: set those
 * with `zinnector apps env set`) and the lines of a `.zinnignore` are left out. Symbolic links are
 * left out too: a link can point outside the folder, and the build refuses one that does.
 *
 * The archive is plain ustar with a PAX record for a path over ustar's limits, built in memory:
 * the upload is capped at 100 MiB compressed anyway.
 */

/** Folders that are dependencies or build caches, never source (outside a git working copy). */
export const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".zinn",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  "coverage",
  ".idea",
  ".vscode",
]);

/** `.env` and its variants hold secrets; `.env.example` / `.env.sample` are documentation. */
export function isSecretFile(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  if (base !== ".env" && !base.startsWith(".env.")) return false;
  return !/\.(example|sample|template|dist)$/.test(base);
}

/** `.zinnignore`: one pattern per line; `#` comments; `dir/` a folder; `*` within a name. */
export function ignoreMatcher(lines: string[]): (path: string) => boolean {
  const rules = lines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const dir = l.endsWith("/");
      const body = l.replace(/^\/+/, "").replace(/\/+$/, "");
      const rx = body
        .split("*")
        .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*");
      const anchored = l.startsWith("/") || body.includes("/");
      return new RegExp(`${anchored ? "^" : "(^|/)"}${rx}${dir ? "/" : "(/|$)"}`);
    });
  return (path: string) => rules.some((r) => r.test(path));
}

export interface PackedFile {
  path: string; // posix, relative to the folder
  mode: number;
  mtime: number;
  size: number;
}

export interface PackPlan {
  files: PackedFile[];
  skipped: { secrets: string[]; links: number; ignored: number };
  viaGit: boolean;
}

function walk(root: string, dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(root, abs, out);
    } else out.push(relative(root, abs).split(sep).join("/"));
  }
}

/** Decide what to pack. Never reads file contents. */
export async function planPack(dir: string): Promise<PackPlan> {
  let candidates: string[] = [];
  let viaGit = false;
  const inside = await git(["rev-parse", "--is-inside-work-tree"], dir, 30_000);
  if (inside.code === 0 && inside.stdout.trim() === "true") {
    const ls = await git(["ls-files", "-z", "-co", "--exclude-standard", "--", "."], dir);
    if (ls.code === 0) {
      viaGit = true;
      candidates = ls.stdout.split("\0").filter(Boolean);
    }
  }
  if (!viaGit) walk(dir, dir, candidates);
  const zinnignore = join(dir, ".zinnignore");
  const ignored = existsSync(zinnignore)
    ? ignoreMatcher(readFileSync(zinnignore, "utf8").split(/\r?\n/))
    : () => false;
  const plan: PackPlan = { files: [], skipped: { secrets: [], links: 0, ignored: 0 }, viaGit };
  for (const path of [...new Set(candidates)].sort()) {
    if (path.split("/").some((p) => p === ".zinn")) continue;
    if (isSecretFile(path)) {
      plan.skipped.secrets.push(path);
      continue;
    }
    if (ignored(path)) {
      plan.skipped.ignored += 1;
      continue;
    }
    let st;
    try {
      st = lstatSync(join(dir, path));
    } catch {
      continue; // listed by git but deleted in the working copy
    }
    if (st.isSymbolicLink()) {
      plan.skipped.links += 1;
      continue;
    }
    if (!st.isFile()) continue;
    plan.files.push({
      path,
      mode: st.mode & 0o111 ? 0o755 : 0o644,
      mtime: Math.floor(st.mtimeMs / 1000),
      size: st.size,
    });
  }
  return plan;
}

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(
  name: string,
  size: number,
  mode: number,
  mtime: number,
  type: string,
  prefix = "",
): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii");
  h.write(octal(0, 8), 116, "ascii");
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(mtime, 12), 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(type, 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, "ascii");
  return h;
}

function pad(size: number): Buffer {
  const rest = size % 512;
  return Buffer.alloc(rest ? 512 - rest : 0, 0);
}

/** Split a path into ustar's name (<=100 bytes) + prefix (<=155), or null when it cannot fit. */
export function ustarSplit(path: string): { name: string; prefix: string } | null {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    const name = parts.slice(i).join("/");
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  return null;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const len = Buffer.byteLength(body);
  let total = len + String(len).length;
  if (String(total).length !== String(len).length) total = len + String(total).length;
  return `${total}${body}`;
}

/** The gzipped tar of `plan`'s files, read from `dir`. */
export function packTarGz(dir: string, plan: PackPlan): Buffer {
  const chunks: Buffer[] = [];
  for (const f of plan.files) {
    const body = readFileSync(join(dir, f.path));
    const split = ustarSplit(f.path);
    if (split) {
      chunks.push(header(split.name, body.length, f.mode, f.mtime, "0", split.prefix));
    } else {
      const pax = Buffer.from(paxRecord("path", f.path), "utf8");
      chunks.push(header("PaxHeader", pax.length, 0o644, f.mtime, "x"), pax, pad(pax.length));
      chunks.push(
        header(f.path.slice(-100).replace(/^[^/]*\//, ""), body.length, f.mode, f.mtime, "0"),
      );
    }
    chunks.push(body, pad(body.length));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}
