import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { resolveSite, listAllSites } from "../lib/resolve.js";
import { findProject, writeProject, requireProject } from "../lib/project.js";
import { ensureGit, originUrl, parseRemote, currentBranch } from "../lib/git.js";
import { ZinnectorError } from "../lib/errors.js";
import { ask, confirm, isInteractive } from "../lib/prompt.js";
import { heading, log, pc, table } from "../lib/ui.js";
import type { SiteRepo } from "../lib/types.js";

/**
 * `zinnector link` — point this working copy at a hosting slot.
 *
 * Two things get connected and they are genuinely different:
 *
 *   the PROJECT → the site   written into zinnector.json, committed, so a
 *                            colleague who clones the repo deploys to the same
 *                            place without being told
 *   the SITE → the repository  written on the PLATFORM, so a push can trigger
 *                            a deploy at all
 *
 * Doing only the first is the commonest way `push` fails later with "no
 * repository connected", so this command offers the second in the same breath.
 */

/** The dashboard screen where a git account is connected. */
const CONNECTIONS_URL = "https://app.zinndigital.com/connections";

/**
 * Which of the organisation's connected git accounts a repository on `host` deploys through.
 *
 * ⛔ W43-81: this used to send the remote's HOST as the provider — `github` for any github.com
 * remote. But a GitHub repository can be connected two ways, and the one the owner ruled the
 * front door (2026-08-26) is the GitHub App install, stored as `github_app`. A customer who had
 * done exactly that was told "No github account is connected", because the token-based
 * `github` connection is a different row. So ask the platform which accounts exist, in its own
 * preference order (`git_deploy.PROVIDER_ORDER`: the app before a token), and refuse with the
 * screen to fix it on when there is none — never guess.
 */
export async function connectedProvider(
  api: ZinnApi,
  orgId: string,
  host: "github" | "gitlab" | null,
): Promise<string> {
  const candidates =
    host === "gitlab"
      ? ["gitlab"]
      : host === "github"
        ? ["github_app", "github"]
        : ["github_app", "github", "gitlab"];
  for (const provider of candidates) {
    const rows = await api
      .request<{ data?: unknown[] }>(`/v1/connections/${provider}`, { org: orgId })
      .catch(() => null);
    if (rows?.data && rows.data.length > 0) return provider;
  }
  throw new ZinnectorError({
    message:
      host === "gitlab"
        ? "your organisation has no GitLab account connected"
        : host === "github"
          ? "your organisation has no GitHub account connected"
          : "your organisation has no git account connected",
    detail: `Connect one under Integrations → Code hosting (${CONNECTIONS_URL}) — for GitHub, install the Zinn Deploy app on the account that owns the repository — then run this again.`,
    remedy: CONNECTIONS_URL,
  });
}

export function registerLink(program: Command): void {
  program
    .command("link")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("point this project at a hosting slot (and connect its repository)")
    .option("--repo <owner/name>", "connect this repository to the site on the platform")
    .option(
      "--provider <name>",
      "the connected account to deploy through: github_app, github or gitlab (default: the one your organisation has connected)",
    )
    .option("--branch <name>", "branch a push deploys from")
    .option("--no-repo", "only write zinnector.json; do not touch the platform")
    .action(
      async (
        ref: string | undefined,
        opts: { repo?: string | false; provider?: string; branch?: string },
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const project = findProject() ?? null;
        if (!project) requireProject();

        let reference = ref;
        if (!reference && isInteractive()) {
          const sites = await listAllSites(api);
          if (sites.length === 0) {
            throw new ZinnectorError({
              message: "there are no sites to link to",
              detail:
                "This key can see no sites. Either the organisation has none, or the key lacks `sites.view`.",
              remedy: "zinnector whoami --scopes",
            });
          }
          heading("Which site does this project deploy to?");
          table(
            sites
              .slice(0, 30)
              .map((s, i) => [
                pc.dim(String(i + 1).padStart(2)),
                pc.bold(s.primary_domain || s.name),
                s.status ?? "",
                pc.dim(s.deploy_target ?? ""),
              ]),
          );
          log.plain("");
          const answer = await ask("site (number, domain or id):");
          const asIndex = Number(answer);
          reference =
            Number.isInteger(asIndex) && asIndex >= 1 && asIndex <= sites.length
              ? sites[asIndex - 1]?.id
              : answer;
        }

        const site = await resolveSite(api, reference);
        const loaded = project ?? requireProject();

        writeProject(loaded.dir, { ...loaded.file, site: site.id });
        log.ok(
          `${pc.bold(loaded.file.name)} ${pc.dim("→")} ${pc.bold(site.primary_domain || site.name)}`,
        );
        log.dim(`  written to ${loaded.path} — commit it so everyone deploys to the same slot`);

        // ⛔ W43-81 (D25915): commander folds `--no-repo` into `repo: false` — there is no
        // `repo_` key. This read `opts.repo_ === false`, which is never true, so `--no-repo`
        // ("do not touch the platform") went on to PUT a repository connection from the git
        // remote. Measured on production: the PUT was sent and refused.
        if (opts.repo === false) return;

        // The platform side. Already connected? Say so and stop; silently
        // re-writing someone's deploy configuration is not a link.
        const existing = await api.get<SiteRepo>(`/v1/sites/${site.id}/repo`).catch(() => null);
        if (existing && !opts.repo) {
          log.plain("");
          log.info(`already deploying from ${pc.bold(existing.full_name)} (${existing.branch})`);
          log.dim(
            `  auto-deploy ${existing.auto_deploy ? "on" : "off"} · webhook ${existing.webhook_registered ? "registered" : pc.yellow("NOT registered")}`,
          );
          return;
        }

        let target = opts.repo;
        if (!target) {
          await ensureGit(loaded.dir);
          const url = await originUrl(loaded.dir);
          const parsed = url ? parseRemote(url) : null;
          if (!parsed) {
            log.plain("");
            log.warn("no git remote to connect");
            log.dim("  Add one, then run `zinnector link --repo owner/name`.");
            return;
          }
          target = `${parsed.owner}/${parsed.repo}`;
          if (isInteractive()) {
            log.plain("");
            const yes = await confirm(`connect ${pc.bold(target)} to this site?`);
            if (!yes) {
              log.dim("  left the platform's deploy configuration alone");
              return;
            }
          }
        }

        const [owner, repo] = target.includes("/") ? target.split("/") : [undefined, target];
        if (!owner || !repo) {
          throw new ZinnectorError({
            message: `“${target}” is not owner/name`,
            remedy: "zinnector link --repo my-org/my-repo",
          });
        }

        const url = await originUrl(loaded.dir).catch(() => null);
        const host = url ? parseRemote(url)?.provider : null;
        const provider = opts.provider ?? (await connectedProvider(api, site.org_id, host ?? null));

        const branch = opts.branch ?? (await currentBranch(loaded.dir).catch(() => "main"));
        const written = await api.put<SiteRepo>(`/v1/sites/${site.id}/repo`, {
          provider,
          owner,
          repo,
          branch,
        });

        log.plain("");
        log.ok(`the platform will deploy ${pc.bold(written.full_name)} (${written.branch})`);
        table([
          ["connected account", written.connected_account || pc.dim("—")],
          ["auto-deploy", written.auto_deploy ? "on" : "off"],
          [
            "webhook",
            written.webhook_registered
              ? pc.green("registered")
              : pc.yellow("not registered — pushes will not deploy on their own"),
          ],
        ]);
        log.plain("");
        log.step(`next: ${pc.cyan("zinnector check")}`);
        log.plain("");
      },
    );
}
