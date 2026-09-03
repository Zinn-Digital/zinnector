import { spawn } from "node:child_process";
import { ZinnectorError } from "./errors.js";

/**
 * The little bit of git the CLI needs.
 *
 * Shelling out to the user's own `git` rather than embedding a library is
 * deliberate: their credential helper, their SSH agent, their signing key and
 * their proxy all already work, and none of that would carry over to a
 * reimplementation. The cost is that git must be installed, and `ensureGit()`
 * says so plainly when it is not.
 */

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function git(args: string[], cwd: string, timeoutMs = 120_000): Promise<GitResult> {
  return new Promise((resolveResult) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += String(d)));
    child.stderr?.on("data", (d) => (stderr += String(d)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    child.once("error", () => {
      clearTimeout(timer);
      resolveResult({ code: 127, stdout, stderr });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveResult({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function ensureGit(cwd: string): Promise<void> {
  const v = await git(["--version"], cwd, 15_000);
  if (v.code !== 0) {
    throw new ZinnectorError({
      message: "git is not installed, or not on your PATH",
      detail:
        "Deploys on this platform are driven from a git repository, so `zinnector push` needs the git command.",
      remedy: "https://git-scm.com/downloads",
    });
  }
  const inside = await git(["rev-parse", "--is-inside-work-tree"], cwd, 15_000);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new ZinnectorError({
      message: "this project is not a git repository",
      detail:
        "The platform deploys from a connected repository, so there needs to be one here to push.",
      remedy: "git init && git add -A && git commit -m 'initial'",
    });
  }
}

export async function currentBranch(cwd: string): Promise<string> {
  const r = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd, 15_000);
  const name = r.stdout.trim();
  if (r.code !== 0 || !name || name === "HEAD") {
    throw new ZinnectorError({
      message: "this repository is not on a branch",
      detail:
        name === "HEAD"
          ? "HEAD is detached, so there is no branch name to push."
          : "git could not name the current branch.",
      remedy: "git switch -c main",
    });
  }
  return name;
}

export async function headCommit(cwd: string): Promise<{ sha: string; subject: string }> {
  const sha = (await git(["rev-parse", "HEAD"], cwd, 15_000)).stdout.trim();
  const subject = (await git(["log", "-1", "--pretty=%s"], cwd, 15_000)).stdout.trim();
  return { sha, subject };
}

/** Paths with uncommitted changes. Empty array means the tree is clean. */
export async function dirtyPaths(cwd: string): Promise<string[]> {
  const r = await git(["status", "--porcelain"], cwd, 30_000);
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Whether `branch` has a configured upstream. */
export async function hasUpstream(cwd: string, branch: string): Promise<boolean> {
  const r = await git(
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{u}`],
    cwd,
    15_000,
  );
  return r.code === 0 && r.stdout.trim().length > 0;
}

/** The `origin` push URL, or null when there is no origin. */
export async function originUrl(cwd: string): Promise<string | null> {
  const r = await git(["remote", "get-url", "origin"], cwd, 15_000);
  if (r.code !== 0) return null;
  return r.stdout.trim() || null;
}

/**
 * Parse `owner/repo` out of any of the URL shapes git remotes come in.
 * Returns null rather than guessing when the shape is not recognised.
 */
export function parseRemote(
  url: string,
): { provider: "github" | "gitlab" | null; owner: string; repo: string } | null {
  const cleaned = url.trim().replace(/\.git$/, "");
  const m = /^(?:https?:\/\/|git@|ssh:\/\/git@)([^/:]+)[/:]([^/]+)\/(.+)$/.exec(cleaned);
  if (!m) return null;
  const host = (m[1] ?? "").toLowerCase();
  const owner = m[2] ?? "";
  const repo = (m[3] ?? "").split("/").pop() ?? "";
  if (!owner || !repo) return null;
  const provider = host.includes("github")
    ? ("github" as const)
    : host.includes("gitlab")
      ? ("gitlab" as const)
      : null;
  return { provider, owner, repo };
}
