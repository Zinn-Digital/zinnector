import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { ZinnectorError } from "./errors.js";

/**
 * `zinnector.json` — the local half of a project.
 *
 * It records which slot this working copy deploys to and what PHP/WordPress it
 * was built against, so `check` has something to compare and `push` has
 * somewhere to go. It is intended to be committed: a colleague who clones the
 * repository should get the same target without being told.
 *
 * ⛔ It holds no secret. The API key lives in the user's config directory
 * (see config.ts), never in the project, because a project file is the thing
 * most likely to end up in a public repository.
 */

export const PROJECT_FILE = "zinnector.json";

export interface ProjectFile {
  $schema?: string;
  name: string;
  /** The site id this project deploys to. Absent until `zinnector link`. */
  site?: string;
  /** PHP the project is developed against, e.g. "8.3". */
  php?: string;
  /** WordPress version pinned for the local playground, or "latest". */
  wordpress?: string;
  /** Which local runtime `zinnector dev` uses. */
  runtime?: "playground" | "docker";
  /** Port the local site is served on. */
  port?: number;
  /** Directory published/synced, relative to the project root. */
  root?: string;
}

export interface LoadedProject {
  path: string;
  dir: string;
  file: ProjectFile;
}

/** Walk up from `cwd` looking for a project file, the way git finds `.git`. */
export function findProject(from: string = process.cwd()): LoadedProject | null {
  let dir = resolve(from);
  for (;;) {
    const candidate = join(dir, PROJECT_FILE);
    if (existsSync(candidate)) {
      return { path: candidate, dir, file: readProject(candidate) };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readProject(path: string): ProjectFile {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ProjectFile;
  } catch {
    throw new ZinnectorError({
      message: `${PROJECT_FILE} is not valid JSON`,
      detail: `Read from ${path}.`,
      remedy: `open ${path}`,
    });
  }
}

export function writeProject(dir: string, file: ProjectFile): string {
  const path = join(dir, PROJECT_FILE);
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
  return path;
}

/** Load a project or explain how to get one. Used by every project command. */
export function requireProject(): LoadedProject {
  const found = findProject();
  if (found) return found;
  throw new ZinnectorError({
    message: `no ${PROJECT_FILE} in this directory or any parent`,
    detail:
      "Zinnector commands that act on a local site need a project. Create one here, or run this from inside an existing project.",
    remedy: "zinnector new my-site",
  });
}

/** The site id for the current project, or an explanation of how to set one. */
export function requireSiteId(project: LoadedProject, override?: string): string {
  const id = override ?? project.file.site;
  if (id) return id;
  throw new ZinnectorError({
    message: "this project is not linked to a site",
    detail:
      "A project needs to know which hosting slot it deploys to. `zinnector link` writes the site id into zinnector.json so everyone who clones the repository gets the same target.",
    remedy: "zinnector link",
  });
}

/**
 * Total size and file count of a directory tree.
 *
 * Used by pre-flight to answer "will this even fit". It skips the directories
 * that are never deployed and would otherwise dominate the figure — counting
 * `node_modules` would report a project as ten times its real deployed size and
 * produce a disk warning that is simply false.
 */
const NEVER_DEPLOYED = new Set([
  "node_modules",
  ".git",
  ".zinnector",
  "vendor/bin",
  ".wordpress",
  ".playground",
  "dist",
  ".next",
  ".cache",
]);

export interface TreeSize {
  bytes: number;
  files: number;
  skipped: string[];
}

export function measureTree(dir: string): TreeSize {
  let bytes = 0;
  let files = 0;
  const skipped: string[] = [];

  const walk = (d: string, depth: number) => {
    if (depth > 40) return;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".htaccess" && e.name !== ".env.example") {
        if (NEVER_DEPLOYED.has(e.name)) skipped.push(e.name);
        continue;
      }
      if (NEVER_DEPLOYED.has(e.name)) {
        skipped.push(e.name);
        continue;
      }
      const full = join(d, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          bytes += statSync(full).size;
          files += 1;
        } catch {
          /* a file that vanished mid-walk is not a measurement error */
        }
      }
    }
  };

  walk(dir, 0);
  return { bytes, files, skipped: [...new Set(skipped)] };
}
