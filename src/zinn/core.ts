// ── `zinn` — the Zinn® Deploy app CLI: pure helpers (ZDGROW-11, docs/254 §"zinn") ─────────────
//
// Everything here is free of I/O so it can be tested without a network or a git binary. The
// commands in ./program.ts wire these to the public API (the `/v1/containers` paths).

/** The `.zinn/app.json` file that links a project directory to one container app. */
export interface AppLink {
  app_id: string;
  name: string;
  host: string;
}

/**
 * The `git status --porcelain` lines that block a deploy. The `.zinn/` link this CLI writes
 * itself is local state, never source, so it never makes a second `zinn deploy` refuse.
 */
export function blockingChanges(porcelain: string[]): string[] {
  return porcelain.filter((line) => {
    const path = line.replace(/^\s*\S{1,2}\s+/, "").replace(/^"|"$/g, "");
    return path !== ".zinn" && path !== ".zinn/" && !path.startsWith(".zinn/");
  });
}

/**
 * The public https clone URL for a git remote, or null when it is not one the build can clone.
 *
 * A build clones a PUBLIC `https` repository (`POST /v1/containers/{id}/builds`), so an ssh
 * remote of a public host is rewritten to its https twin and anything else is refused rather
 * than sent to fail later inside the build job.
 */
export function cloneUrl(remote: string): string | null {
  const r = remote.trim();
  const ssh = /^(?:ssh:\/\/)?git@([a-z0-9.-]+)[:/]([^\s]+?)(?:\.git)?\/?$/i.exec(r);
  if (ssh) return `https://${(ssh[1] ?? "").toLowerCase()}/${ssh[2]}.git`;
  // The host part admits no `@`, so a remote carrying credentials (`https://user:token@host/…`)
  // is refused here and its token never leaves the machine.
  const https = /^https:\/\/([a-z0-9.-]+)\/([^\s?#]+?)(?:\.git)?\/?$/i.exec(r);
  if (!https) return null;
  return `https://${(https[1] ?? "").toLowerCase()}/${https[2]}.git`;
}

/** A name the API accepts for a new app (≤ 80 chars), from a directory name. */
export function appName(dir: string): string {
  const base =
    dir
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? "";
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return clean || "my-app";
}

/**
 * The app's plain environment as a dotenv file. Values are quoted and escaped so a value with a
 * space, a quote or a newline reads back as itself (docker `--env-file` and dotenv both).
 */
export function dotenv(env: Record<string, string>): string {
  return (
    Object.keys(env)
      .sort()
      .map((k) => `${k}=${JSON.stringify(env[k] ?? "")}`)
      .join("\n") + (Object.keys(env).length ? "\n" : "")
  );
}

/**
 * The secrets the live app has that this shell does not. Their VALUES are never returned by the
 * API (write-only by design), so the developer sets them locally; we name what is missing.
 */
export function missingSecrets(names: string[], local: NodeJS.ProcessEnv): string[] {
  return names.filter((n) => !local[n]).sort();
}

/** How `zinn dev` runs the project, decided from what is in the directory. */
export type DevPlan =
  | { kind: "docker"; port: number }
  | { kind: "npm"; script: "dev" | "start" }
  | { kind: "command"; command: string }
  | { kind: "none" };

export function devPlan(opts: {
  command?: string | undefined;
  hasDockerfile: boolean;
  packageScripts: Record<string, string> | null;
  port: number;
}): DevPlan {
  if (opts.command) return { kind: "command", command: opts.command };
  if (opts.packageScripts?.["dev"]) return { kind: "npm", script: "dev" };
  if (opts.packageScripts?.["start"]) return { kind: "npm", script: "start" };
  if (opts.hasDockerfile) return { kind: "docker", port: opts.port };
  return { kind: "none" };
}

/** A build in one of these states will not change again. */
export function buildFinished(status: string): boolean {
  return status === "succeeded" || status === "failed";
}
