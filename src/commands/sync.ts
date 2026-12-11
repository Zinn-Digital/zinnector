import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { ApiError, ZinnectorError } from "../lib/errors.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import { resolveSite } from "../lib/resolve.js";
import { data, heading, log, orDash, pc, table } from "../lib/ui.js";
import type { Site, SiteRepo, SiteRepoSync } from "../lib/types.js";

/**
 * `zinnector sync` — two-way sync between a hosted site and its repository (W43-54).
 *
 * ⛔ Before this command the CLI could USE two-way sync (`pull` runs it when it is on) and could
 * not turn it on, read where it stood, or clear a held one — each of those sent a developer to
 * the dashboard's Deploy tab mid-terminal-session. `pull`'s own refusal said *"choose which one
 * wins on the site's Deploy tab"*, which is a remedy the tool that printed it could not perform.
 *
 * The two directions, which this help text states because they are easy to conflate:
 *
 *   site → repository   `zinnector sync run` commits the live files and pushes the branch
 *   repository → site   `zinnector push` (or `deploy`) builds the branch and publishes it
 *
 * ⭐ Every call is the REST endpoint the Deploy tab uses, and every guard is the server's: the
 * own-account gate, good standing, and the refusal to resolve a sync that is not held.
 */

function render(site: { primary_domain: string; name: string }, sync: SiteRepoSync): void {
  heading(`Two-way sync — ${site.primary_domain || site.name}`);
  log.plain("");
  const held = sync.state === "conflict" || sync.state === "adopt";
  table([
    ["repository", `${orDash(sync.repository)} ${pc.dim(`(${sync.branch})`)}`],
    [
      "available",
      sync.available ? pc.green("yes") : pc.yellow(`no — ${orDash(sync.unavailable_reason)}`),
    ],
    ["sync", sync.enabled ? pc.green("on") : pc.dim("off")],
    ["state", held ? pc.yellow(`${sync.state} — held, waiting for a decision`) : sync.state],
    ...(sync.subdir ? [["subdirectory", sync.subdir] as [string, string]] : []),
    ["last sync", orDash(sync.last_sync_at)],
    ...(sync.last_sync_note ? [["note", sync.last_sync_note] as [string, string]] : []),
    ...(sync.conflict_commit
      ? [["repository commit", sync.conflict_commit.slice(0, 12)] as [string, string]]
      : []),
  ]);
  const runs = sync.runs ?? [];
  if (runs.length) {
    log.plain("");
    table(
      runs
        .slice(0, 5)
        .map((r) => [
          r.state,
          `${r.changed} changed`,
          orDash(r.commit?.slice(0, 12)),
          pc.dim(r.created_at),
        ]),
      { head: ["run", "files", "commit", "when"] },
    );
  }
  log.plain("");
  if (held) {
    log.step(
      `next: ${pc.cyan("zinnector sync resolve --keep site")} ${pc.dim("or")} ${pc.cyan("--keep repository")}`,
    );
  }
}

/**
 * A refusal the server EXPLAINED deserves the command that fixes it, not `zinnector --help`.
 *
 * ⛔ W43-81 (D25924): the engine answers 422 *"This GitHub connection has no usable credential.
 * Reconnect the account and try again."* — a sentence a person can act on — and the CLI printed
 * `try zinnector --help` underneath it, which lists commands and reconnects nothing. §6 says an
 * error says what went wrong AND how to fix it; a remedy that cannot fix it is the half that was
 * missing. The repository is already known here, so the remedy is the literal reconnect command.
 */
export async function reconnectRemedy(api: ZinnApi, site: Site, err: unknown): Promise<unknown> {
  if (!(err instanceof ApiError) || err.status !== 422) return err;
  if (!/no usable credential|reconnect the account/i.test(err.detail ?? "")) return err;
  const repo = await api.get<SiteRepo>(`/v1/sites/${site.id}/repo`).catch(() => null);
  const target = repo?.full_name ? ` --repo ${repo.full_name}` : "";
  return new ZinnectorError({
    message: err.message,
    detail: err.detail,
    remedy: `zinnector link ${site.primary_domain || site.name}${target}`,
  });
}

export function registerSync(program: Command): void {
  const sync = program
    .command("sync")
    .description("two-way sync between a site's live files and its repository")
    .addHelpText(
      "after",
      `
  site → repository   ${pc.cyan("zinnector sync run")}   commits the live files and pushes the branch
  repository → site   ${pc.cyan("zinnector push")}       builds the branch and publishes it

Needs a repository connected (${pc.cyan("zinnector link")}) on your own GitHub account.
`,
    );

  sync
    .command("status", { isDefault: true })
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("where two-way sync stands, and its last runs")
    .option("--json", "machine-readable output")
    .action(async (ref: string | undefined, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      const state = await api.get<SiteRepoSync>(`/v1/sites/${site.id}/repo/sync`);
      if (opts.json) return data(JSON.stringify(state, null, 2));
      render(site, state);
    });

  for (const [name, enabled] of [
    ["on", true],
    ["off", false],
  ] as const) {
    sync
      .command(name)
      .argument(
        "[site]",
        "a site id, primary domain or name — defaults to the site linked in zinnector.json",
      )
      .description(
        enabled ? "turn two-way sync on (pushes nothing by itself)" : "turn two-way sync off",
      )
      .option("--subdir <path>", "only sync this subdirectory of the site")
      .option("--json", "machine-readable output")
      .action(async (ref: string | undefined, opts: { subdir?: string; json?: boolean }) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const site = await resolveSite(api, ref);
        const state = await api.put<SiteRepoSync>(`/v1/sites/${site.id}/repo/sync`, {
          enabled,
          ...(opts.subdir !== undefined ? { subdir: opts.subdir } : {}),
        });
        if (opts.json) return data(JSON.stringify(state, null, 2));
        log.ok(`two-way sync is ${enabled ? "on" : "off"}`);
        render(site, state);
        if (enabled) log.step(`next: ${pc.cyan("zinnector sync run")}`);
      });
  }

  sync
    .command("run")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("commit the site's live files to its repository now")
    .option("--json", "machine-readable output")
    .action(async (ref: string | undefined, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      const state = await api
        .post<SiteRepoSync>(`/v1/sites/${site.id}/repo/sync/run`, {}, { timeoutMs: 180_000 })
        .catch(async (err: unknown) => {
          throw await reconnectRemedy(api, site, err);
        });
      if (opts.json) return data(JSON.stringify(state, null, 2));
      const latest = state.runs?.[0];
      if (state.state === "conflict" || state.state === "adopt") {
        log.warn("the sync is HELD — the repository moved since the last agreed commit");
        log.dim("  Nothing was pushed and nothing was overwritten on either side.");
        process.exitCode = 1;
      } else if (state.state === "error") {
        log.warn("the platform reported a sync error");
        process.exitCode = 1;
      } else if (latest) {
        log.ok(
          latest.changed > 0
            ? `committed ${latest.changed} changed file${latest.changed === 1 ? "" : "s"} ${pc.dim(orDash(latest.commit?.slice(0, 12)))}`
            : "the repository already matched the site",
        );
      }
      render(site, state);
      if (process.exitCode !== 1) log.step(`next: ${pc.cyan("git pull")} in your clone`);
    });

  sync
    .command("resolve")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("clear a held sync by choosing which side wins")
    .requiredOption(
      "--keep <side>",
      "site (commit the site on top) or repository (discard the site's unsynced changes)",
    )
    .option("--yes", "do not ask")
    .option("--json", "machine-readable output")
    .action(
      async (ref: string | undefined, opts: { keep: string; yes?: boolean; json?: boolean }) => {
        if (opts.keep !== "site" && opts.keep !== "repository") {
          throw new ZinnectorError({
            message: `“${opts.keep}” is not a side`,
            detail: "Use site or repository.",
            remedy: "zinnector sync resolve --keep site",
          });
        }
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const site = await resolveSite(api, ref);
        if (opts.keep === "repository" && !opts.yes) {
          if (!isInteractive()) {
            throw new ZinnectorError({
              message: "keeping the repository discards the site's unsynced changes",
              detail: "Nothing was changed. Re-run with --yes to confirm from a script.",
              remedy: "zinnector sync resolve --keep repository --yes",
            });
          }
          const go = await confirm(
            `apply the repository to ${site.primary_domain} and DISCARD the site's unsynced changes?`,
            false,
          );
          if (!go)
            throw new ZinnectorError({
              message: "nothing was changed",
              remedy: "zinnector sync status",
            });
        }
        const state = await api.post<SiteRepoSync>(
          `/v1/sites/${site.id}/repo/sync/resolve`,
          { keep: opts.keep },
          { timeoutMs: 180_000 },
        );
        if (opts.json) return data(JSON.stringify(state, null, 2));
        log.ok(`kept the ${opts.keep}`);
        render(site, state);
      },
    );
}
