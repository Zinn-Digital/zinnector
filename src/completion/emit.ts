// Writes the generated terminal completions (ZDQ-27) for both binaries. Run via `node completion.mjs`.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Command } from "commander";
import { buildProgram } from "../program.js";
import { buildZinnProgram } from "../zinn/program.js";
import { figSpecSource, warpWorkflows } from "./fig.js";

// Warp reviewers take a handful of useful workflows per tool, not every leaf command.
export const WARP_PICKS = new Set([
  "zinn_deploy.yaml",
  "zinn_dev.yaml",
  "zinn_login.yaml",
  "zinnector_apps_deploy.yaml",
  "zinnector_apps_logs.yaml",
  "zinnector_apps_rollback.yaml",
  "zinnector_apps_status.yaml",
  "zinnector_backup_now.yaml",
  "zinnector_check.yaml",
  "zinnector_new.yaml",
  "zinnector_pull.yaml",
  "zinnector_push.yaml",
]);

export function programs(): Command[] {
  return [buildZinnProgram(), buildProgram()];
}

export function emit(root: string): string[] {
  const written: string[] = [];
  for (const p of programs()) {
    const name = p.name();
    mkdirSync(join(root, "fig"), { recursive: true });
    const fig = join(root, "fig", `${name}.ts`);
    writeFileSync(fig, figSpecSource(p));
    written.push(fig);
    const dir = join(root, "warp", name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const w of warpWorkflows(p).filter((x) => WARP_PICKS.has(x.file))) {
      writeFileSync(join(dir, w.file), w.yaml);
      written.push(join(dir, w.file));
    }
  }
  return written;
}

// Only when run as the bundled script, never on import (vitest passes its own argv).
const target = process.argv[2];
if (target && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = emit(target);
  console.log(`wrote ${files.length} files under ${target}`);
}
