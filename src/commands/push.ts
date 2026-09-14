import type { Command } from "commander";
import { ZinnApi, sleep } from "../lib/api.js";
import { resolveSite } from "../lib/resolve.js";
import { findProject } from "../lib/project.js";
import { runPreflight } from "../preflight/run.js";
import { renderFindings } from "./check.js";
import { statusChip } from "./sites.js";
import { ensureGit, currentBranch, dirtyPaths, git, headCommit, hasUpstream } from "../lib/git.js";
import { ZinnectorError } from "../lib/errors.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import { heading, log, pc, spinner, table, orDash } from "../lib/ui.js";
import type { Paged, Site, SiteDeploy, SiteDeployment } from "../lib/types.js";

/** DeployStatus values that mean the workflow has stopped moving. */
const TERMINAL = new Set(["live", "failed", "idle"]);

export function registerPush(program: Command): void {
  program
    .command("push")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("pre-flight, push your commits, and deploy")
    .option("-f, --force", "deploy even when pre-flight has findings")
    .option("--skip-checks", "do not run pre-flight at all")
    .option(
      "--probe",
      "measure the local runtime during pre-flight instead of trusting zinnector.json",
    )
    .option("--no-wait", "trigger the deploy and exit without watching it")
    .option("--no-git", "do not run git push; deploy whatever the platform already has")
    .option("--dry-run", "do everything except the deploy")
    .action(
      async (
        ref: string | undefined,
        opts: {
          force?: boolean;
          skipChecks?: boolean;
          probe?: boolean;
          wait: boolean;
          git: boolean;
          dryRun?: boolean;
        },
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const project = findProject();
        const site = await resolveSite(api, ref);

        heading(`Deploy to ${site.primary_domain || site.name}`, site.id);
        if (api.isSandbox) {
          log.plain("");
          log.warn("this is a SANDBOX key");
        }

        // ── 1. pre-flight ────────────────────────────────────────────────────
        if (!opts.skipChecks) {
          const result = await runPreflight({
            api,
            site,
            project,
            probe: Boolean(opts.probe),
          });
          const { summary } = result;

          if (summary.problems.length > 0) {
            log.plain("");
            renderFindings(summary.problems, { all: false });
            log.plain(
              `  ${pc.dim(`${summary.passed} other checks passed`)}` +
                (summary.unknown > 0 ? pc.dim(`, ${summary.unknown} could not be checked`) : ""),
            );
            log.plain("");

            // ⚖️ Warn and allow. The owner's instruction was explicit: pre-flight
            // warns before a push and the developer can override and push
            // anyway. A tool that refuses gets uninstalled.
            if (!opts.force) {
              if (!isInteractive()) {
                throw new ZinnectorError({
                  message: `pre-flight found ${summary.problems.length} thing${summary.problems.length === 1 ? "" : "s"} to look at`,
                  detail:
                    "Nothing was deployed. This shell is not interactive, so there was nobody to ask — pass --force to deploy anyway.",
                  remedy: "zinnector push --force",
                });
              }
              const go = await confirm("deploy anyway?", false);
              if (!go) {
                log.plain("");
                log.step("nothing was deployed");
                log.plain("");
                return;
              }
            } else {
              log.warn("--force: deploying past the findings above");
            }
          } else {
            log.plain("");
            log.ok(
              `pre-flight clear${summary.unknown > 0 ? pc.dim(` (${summary.unknown} could not be checked)`) : ""}`,
            );
          }
        }

        // ── 2. git push ──────────────────────────────────────────────────────
        let pushedCommit: string | null = null;
        if (opts.git && project) {
          await ensureGit(project.dir);
          const branch = await currentBranch(project.dir);
          const dirty = await dirtyPaths(project.dir);

          if (dirty.length > 0) {
            log.plain("");
            log.warn(
              `${dirty.length} uncommitted change${dirty.length === 1 ? "" : "s"} will NOT be deployed`,
            );
            for (const d of dirty.slice(0, 10)) log.dim(`    ${d}`);
            if (dirty.length > 10) log.dim(`    …and ${dirty.length - 10} more`);
            log.plain("");
            // The platform deploys what is in the repository, so an uncommitted
            // file is invisible to it. Saying "deployed" here without saying
            // this is how somebody spends an hour wondering why their change is
            // not live.
            if (!opts.force && isInteractive()) {
              const go = await confirm("continue without them?", false);
              if (!go) {
                log.step("nothing was deployed");
                return;
              }
            }
          }

          const { sha, subject } = await headCommit(project.dir);
          pushedCommit = sha;

          if (opts.dryRun) {
            log.step(`would push ${branch} (${sha.slice(0, 8)} ${subject})`);
          } else {
            const spin = spinner(`pushing ${branch}`);
            const upstream = await hasUpstream(project.dir, branch);
            const args = upstream
              ? ["push", "origin", branch]
              : ["push", "--set-upstream", "origin", branch];
            const res = await git(args, project.dir, 300_000);
            if (res.code !== 0) {
              spin.fail("git push failed");
              throw new ZinnectorError({
                message: "git push failed, so nothing was deployed",
                detail: (res.stderr || res.stdout).trim().slice(0, 800),
                remedy: `git push origin ${branch}`,
              });
            }
            const upToDate = /Everything up-to-date/i.test(res.stderr + res.stdout);
            spin.succeed(
              upToDate
                ? `origin/${branch} was already up to date`
                : `pushed ${branch} ${pc.dim(sha.slice(0, 8))}`,
            );
          }
        }

        if (opts.dryRun) {
          log.plain("");
          log.step("--dry-run: no deploy was triggered");
          log.plain("");
          return;
        }

        // ── 3. deploy ────────────────────────────────────────────────────────
        const before = await api.get<SiteDeploy>(`/v1/sites/${site.id}/deploy`).catch(() => null);

        if (before && !before.can_deploy) {
          log.plain("");
          log.info(
            `a deploy is already running (${statusChip(before.status)}) — watching that one instead of starting a second`,
          );
        } else {
          const spin = spinner("starting the deploy");
          try {
            await api.post<SiteDeploy>(`/v1/sites/${site.id}/deploy`, {});
            spin.succeed("deploy started");
          } catch (err) {
            spin.fail("the deploy was not accepted");
            throw err;
          }
        }

        if (!opts.wait) {
          log.plain("");
          log.step(`not waiting — ${pc.cyan(`zinnector deploys ${site.id}`)} shows progress`);
          log.plain("");
          return;
        }

        await watchDeploy(api, site, pushedCommit);
      },
    );

  program
    .command("deploy")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("redeploy what the platform already has, without pushing")
    .option("--no-wait", "trigger and exit")
    .action(async (ref: string | undefined, opts: { wait: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      heading(`Redeploy ${site.primary_domain || site.name}`, site.id);
      const spin = spinner("starting the deploy");
      await api.post<SiteDeploy>(`/v1/sites/${site.id}/deploy`, {});
      spin.succeed("deploy started");
      if (opts.wait) await watchDeploy(api, site, null);
    });

  program
    .command("deploys")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("a site's deploy history")
    .option("--json", "machine-readable output")
    .option("-n, --limit <n>", "how many to show", "10")
    .action(async (ref: string | undefined, opts: { json?: boolean; limit: string }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      const res = await api.get<Paged<SiteDeployment> | SiteDeployment[]>(
        `/v1/sites/${site.id}/deployments`,
      );
      const items = Array.isArray(res) ? res : (res.results ?? res.items ?? res.data ?? []);
      if (opts.json) {
        process.stdout.write(JSON.stringify(items, null, 2) + "\n");
        return;
      }
      heading(`Deploys — ${site.primary_domain || site.name}`, `${items.length}`);
      if (items.length === 0) {
        log.plain("");
        log.info("this site has never been deployed");
        log.plain("");
        return;
      }
      table(
        items
          .slice(0, Number(opts.limit) || 10)
          .map((d) => [
            statusChip(d.status),
            orDash(d.commit?.slice(0, 8)),
            orDash(d.branch),
            orDash(d.trigger),
            pc.dim(d.created_at ?? ""),
            orDash(d.commit_message?.slice(0, 48)),
          ]),
        { head: ["status", "commit", "branch", "trigger", "started", "message"] },
      );
      log.plain("");
    });
}

/**
 * Poll until the deploy stops moving.
 *
 * Polling `getSiteDeploy` is the documented way to do this — the spec says it
 * is a cheap database read that never calls a build provider — so a 2-second
 * interval is cheap for us and responsive for the user.
 */
export async function watchDeploy(
  api: ZinnApi,
  site: Site,
  expectedCommit: string | null,
): Promise<void> {
  const spin = spinner("waiting for the deploy");
  const startedAt = Date.now();
  let last = "";
  let final: SiteDeploy | null = null;

  // 30 minutes. A build that has not finished by then is not going to be
  // resolved by us waiting longer, and the message says how to keep watching.
  const deadline = startedAt + 30 * 60_000;

  while (Date.now() < deadline) {
    await sleep(2000);
    const state = await api
      .request<SiteDeploy>(`/v1/sites/${site.id}/deploy`, { noRetry: true })
      .catch(() => null);
    if (!state) continue;

    if (state.status !== last) {
      last = state.status;
      spin.update(`${state.status}${elapsed(startedAt)}`);
    }
    if (TERMINAL.has(state.status)) {
      // `idle` immediately after a trigger means the workflow has not been
      // picked up yet, not that it finished. Only treat it as terminal once the
      // site has actually been deployed at some point.
      if (state.status === "idle" && !state.last_deployed_at) continue;
      final = state;
      break;
    }
  }

  if (!final) {
    spin.stop();
    log.plain("");
    log.warn("still deploying after 30 minutes — leaving it running");
    log.dim(`  ${pc.cyan(`zinnector deploys ${site.id}`)}`);
    log.plain("");
    return;
  }

  if (final.status === "failed") {
    spin.fail(`deploy failed${elapsed(startedAt)}`);
    log.plain("");
    if (final.message) {
      log.plain(`  ${final.message}`);
      log.plain("");
    }
    log.dim(`  build log: ${pc.cyan(`zinnector logs ${site.id} --build`)}`);
    log.plain("");
    process.exitCode = 1;
    return;
  }

  spin.succeed(`live${elapsed(startedAt)}`);
  log.plain("");
  table([
    ["url", final.live_url ? pc.cyan(final.live_url) : pc.dim("—")],
    ["commit", orDash(final.commit?.slice(0, 12))],
    ["deployed", orDash(final.last_deployed_at)],
  ]);

  // A deploy that succeeded on a DIFFERENT commit than the one just pushed is
  // a success the user must not read as "my change is live" (§2.54 — the same
  // measurement, a different noun).
  if (
    expectedCommit &&
    final.commit &&
    !expectedCommit.startsWith(final.commit) &&
    !final.commit.startsWith(expectedCommit)
  ) {
    log.plain("");
    log.warn("the deployed commit is not the one that was just pushed");
    log.dim(`    pushed   ${expectedCommit.slice(0, 12)}`);
    log.dim(`    deployed ${final.commit.slice(0, 12)}`);
    log.dim("  A webhook may have deployed an earlier commit first. Re-run to deploy the latest.");
  }
  log.plain("");
}

function elapsed(since: number): string {
  const s = Math.round((Date.now() - since) / 1000);
  return pc.dim(`  ${s}s`);
}
