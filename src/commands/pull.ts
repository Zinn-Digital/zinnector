import type { Command } from "commander";
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { ZinnApi, sleep } from "../lib/api.js";
import { ZinnectorError, ApiError } from "../lib/errors.js";
import { dirtyPaths, git, originUrl, parseRemote } from "../lib/git.js";
import { findProject, writeProject, type LoadedProject, type ProjectFile } from "../lib/project.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import {
  ageHours,
  chooseSeam,
  newestRestorable,
  pickBackup,
  restorableNewestFirst,
  planArchive,
  skippedByReason,
  type ArchivePlan,
  type BackupRow,
  type Seam,
} from "../lib/pullplan.js";
import { resolveSite } from "../lib/resolve.js";
import { heading, log, pc, spinner, table } from "../lib/ui.js";
import type { Site, SiteRepo, SiteRepoSync, SiteWordPress } from "../lib/types.js";

/**
 * `zinnector pull` / `zinnector clone` — a hosted site's FILES, on your machine, for local dev.
 *
 * ⛔ **What this is not, said before the recipe rather than after it.** It is not a copy of
 * the site. Media that has been offloaded to object storage is not in any archive,
 * `wp-config.php` is left behind on purpose because it holds the LIVE database credentials,
 * and WordPress core is supplied by the runtime at the version the slot runs. What comes
 * down is `wp-content` — the themes, plugins, mu-plugins, languages and (by default)
 * uploads that are actually yours to work on — into the same `wp-content`-shaped project
 * `zinnector new` creates, so `zinnector dev` serves it in the next breath. Every run prints
 * the same list, with counts.
 *
 * ⭐ **And the database, since W43-95 — owner ruling, 2026-09-15.** A FLEET archive is
 * `dump.sql` beside `www/` — `own_worker.backup` writes exactly those two members, and on
 * 2026-09-15 all 507 backup rows on production carried an unrecorded `archive_layout`,
 * i.e. every archive this estate holds is that shape. (An external-channel archive is a
 * document root in place and may carry no dump at all, which is why `findDatabaseDump`
 * returns `null` rather than assuming.) This command
 * used to list it under "left behind" and delete it with the rest of the temporary files. A
 * developer who had been handed one site could therefore pull the theme they were hired to
 * change and had nothing to look at it against. `pull` now writes the dump to
 * `database.sql` in the project root and `zinnector dev` imports it, so the second command
 * a developer types gives them the real site. `--no-database` opts out.
 *
 * ⚠️ **A site's database holds its visitors' personal data.** The consent for that is the
 * owner's and is taken where it belongs — on the screen where they share the site, which
 * names it — and every archive carrying a database is recorded in the owner's audit log at
 * the moment its download credential is minted, whatever the client then does with it.
 *
 * ⛔ **Never overwrites either side silently.** On the git seam a held sync stops here with
 * both commits named; a dirty working copy is refused rather than merged over. On the
 * backup seam the extraction is additive over your tree; use `--clean` to wipe `wp-content`
 * first, and it asks.
 */

const CACHE_DIR = ".zinnector";
const TAKE_LIST = "pull-take.txt";

interface PullOptions {
  via: string;
  fresh?: boolean;
  maxAge: string;
  full?: boolean;
  uploads: boolean;
  database: boolean;
  liveConfig?: boolean;
  clean?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

export function registerPull(program: Command): void {
  program
    .command("pull")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description(
      "pull a hosted site's files into this project for local dev — and re-run to re-sync",
    )
    .option("--via <seam>", "auto (default), git, or backup", "auto")
    .option(
      "--fresh",
      "take a new backup rather than using the latest one (spends an on-demand slot)",
    )
    .option("--max-age <hours>", "accept the latest backup if it is younger than this", "24")
    .option("--full", "the whole document root, WordPress core included (default: wp-content only)")
    .option("--no-uploads", "leave wp-content/uploads (media) behind")
    .option("--no-database", "leave the site's database behind — take the files only")
    .option("--live-config", "also write wp-config.php — it holds the LIVE database credentials")
    .option("--clean", "empty wp-content before extracting, so deletions on the site are mirrored")
    .option("--dry-run", "say what would happen and stop")
    .option("--yes", "do not ask")
    .addHelpText(
      "after",
      `
  ${pc.dim("$")} zinnector pull                     ${pc.dim("# into the linked project")}
  ${pc.dim("$")} zinnector pull client.example.com  ${pc.dim("# name the site")}
  ${pc.dim("$")} zinnector pull --fresh --no-uploads

${pc.bold("What comes down, and what does not")}
  ✔ wp-content — themes, plugins, mu-plugins, languages, uploads
  ✔ the database            ${pc.dim("as database.sql; zinnector dev imports it. --no-database to skip")}
  ✖ offloaded media         ${pc.dim("objects in storage are not in any archive")}
  ✖ wp-config.php           ${pc.dim("live credentials; --live-config if you really need it")}
  ✖ WordPress core          ${pc.dim("the runtime supplies the slot's version; --full to take it")}

${pc.bold("The database is real data")}  It is the live site's, so it holds whatever your
visitors gave it — comments, orders, accounts. It is written to ${pc.cyan("database.sql")} and
git-ignored, never committed. The site's owner sees every export in their audit log.

${pc.bold("How")}  When the site syncs to its own repository and this is a clone of it, the platform
commits the live files there and this fast-forwards — exact and incremental. Otherwise the
latest backup is downloaded and wp-content is taken out of it.
`,
    )
    .action(async (ref: string | undefined, opts: PullOptions) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const project = findProject();
      const site = await resolveSite(api, ref ?? project?.file.site);
      const dir = project?.dir ?? process.cwd();
      heading(`Pull ${site.primary_domain || site.name}`, site.id);
      await pull(api, site, dir, project, opts);
    });

  program
    .command("clone")
    .argument("<site>", "the hosted site to copy — an id, primary domain or name")
    .argument("[dir]", "directory to create — defaults to the site's primary domain")
    .description("make a local project from a hosted site: clone its repository or pull its files")
    .option("--via <seam>", "auto (default), git, or backup", "auto")
    .option("--fresh", "take a new backup rather than using the latest one")
    .option("--full", "the whole document root, WordPress core included")
    .option("--no-uploads", "leave wp-content/uploads (media) behind")
    .option("--no-database", "leave the site's database behind — take the files only")
    .option("--live-config", "also write wp-config.php — it holds the LIVE database credentials")
    .option("--yes", "do not ask")
    .addHelpText(
      "after",
      `
  ${pc.dim("$")} zinnector clone client.example.com
  ${pc.dim("$")} cd client.example.com && zinnector dev

Works for a site an owner shared with you: sign in with ${pc.cyan("zinnector login")} first.
`,
    )
    .action(
      async (
        ref: string,
        dirArg: string | undefined,
        opts: Omit<PullOptions, "maxAge" | "clean" | "dryRun">,
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const site = await resolveSite(api, ref);
        const name = dirArg ?? safeDirName(site.primary_domain || site.name || site.id);
        const dir = resolve(process.cwd(), name);
        heading(`Clone ${site.primary_domain || site.name}`, dir);

        if (existsSync(dir)) {
          throw new ZinnectorError({
            message: `${dir} already exists`,
            detail:
              "Nothing was written. Run `zinnector pull` inside it to re-sync, or choose another directory.",
            remedy: `cd ${name} && zinnector pull`,
          });
        }

        const repo = await api.get<SiteRepo>(`/v1/sites/${site.id}/repo`).catch(() => null);
        const sync = repo
          ? await api.get<SiteRepoSync>(`/v1/sites/${site.id}/repo/sync`).catch(() => null)
          : null;
        const wantGit =
          opts.via !== "backup" && repo !== null && sync !== null && sync.available && sync.enabled;

        if (wantGit && repo) {
          const url = cloneUrl(repo);
          const spin = spinner(`cloning ${repo.full_name}`);
          const res = await git(
            ["clone", "--branch", repo.branch, url, dir],
            process.cwd(),
            600_000,
          );
          if (res.code !== 0) {
            spin.fail("git clone failed");
            throw new ZinnectorError({
              message: `could not clone ${repo.full_name}`,
              detail:
                (res.stderr || res.stdout).trim().slice(0, 800) +
                "\n\nYour own git credentials are used for the clone — the platform never lends you its token.",
              remedy: `git clone ${url}`,
            });
          }
          spin.succeed(`cloned ${repo.full_name} (${repo.branch})`);
        } else {
          mkdirSync(dir, { recursive: true });
        }

        // ⛔ W43-54 (D25032): this wrote `php 8.3, wordpress latest` for EVERY site — measured
        // on a static site, whose zinnector.json then told `dev` and `check` to treat plain
        // HTML as a WordPress install. Only a WordPress site gets the WordPress fields.
        const isWordPress = isWordPressSite(site);
        const wp = isWordPress
          ? await api.get<SiteWordPress>(`/v1/sites/${site.id}/wordpress`).catch(() => null)
          : null;
        const file: ProjectFile = {
          $schema: "https://zinndigital.com/schema/zinnector.json",
          name,
          site: site.id,
          ...(isWordPress
            ? {
                php: site.php_version || "8.3",
                wordpress: wp?.version && /^\d/.test(wp.version) ? wp.version : "latest",
                runtime: "playground" as const,
                port: 9400,
              }
            : site.php_version
              ? { php: site.php_version }
              : {}),
        };
        // ⛔⛔ W43-54 (D25034): the project file and .gitignore used to be written HERE, before
        // the pull — so on the git seam the fresh clone was dirty with two files `clone` had
        // just created, and `pullViaGit` refused it ("your working copy has uncommitted
        // changes"). Every git-seam clone ended in that refusal; measured on production
        // 2026-09-12. They are written after the pull now, when there is nothing left to refuse.
        await pull(api, site, dir, null, {
          via: wantGit ? "git" : "backup",
          fresh: opts.fresh,
          maxAge: "24",
          full: opts.full,
          uploads: opts.uploads,
          database: opts.database,
          liveConfig: opts.liveConfig,
          yes: true,
        });
        const path = writeProject(dir, file);
        ensureGitignore(dir);
        log.ok(
          `wrote ${pc.dim(path)} ${pc.dim(isWordPress ? `(php ${file.php}, wordpress ${file.wordpress})` : `(${site.stack_type || "site"})`)}`,
        );

        log.plain("");
        log.step(isWordPress ? "run it:" : "work on it:");
        log.plain(`    ${pc.cyan(`cd ${name}`)}`);
        log.plain(`    ${pc.cyan(isWordPress ? "zinnector dev" : "zinnector push")}`);
        log.plain("");
      },
    );
}

async function pull(
  api: ZinnApi,
  site: Site,
  dir: string,
  project: LoadedProject | null,
  opts: PullOptions,
): Promise<void> {
  const requested = opts.via as Seam | "auto";
  if (!["auto", "git", "backup"].includes(requested)) {
    throw new ZinnectorError({
      message: `“${opts.via}” is not a seam`,
      detail: "Use auto, git or backup.",
      remedy: "zinnector pull --via backup",
    });
  }

  const repo = await api.get<SiteRepo>(`/v1/sites/${site.id}/repo`).catch(() => null);
  const sync = repo
    ? await api.get<SiteRepoSync>(`/v1/sites/${site.id}/repo/sync`).catch(() => null)
    : null;
  const origin = await originUrl(dir).catch(() => null);
  const parsed = origin ? parseRemote(origin) : null;
  const localCloneMatches =
    repo !== null &&
    parsed !== null &&
    `${parsed.owner}/${parsed.repo}`.toLowerCase() === repo.full_name.toLowerCase();

  const choice = chooseSeam(requested, {
    connected: repo !== null,
    available: Boolean(sync?.available),
    enabled: Boolean(sync?.enabled),
    localCloneMatches,
  });
  log.plain("");
  log.info(`via ${pc.bold(choice.seam)} ${pc.dim(`— ${choice.because}`)}`);

  if (choice.seam === "git") {
    if (!repo || !sync) {
      throw new ZinnectorError({
        message: "this site has no repository to pull from",
        detail: "`--via git` needs a connected repository with two-way sync on.",
        remedy: `zinnector link --repo owner/name && zinnector sync on ${site.id}`,
      });
    }
    await pullViaGit(api, site, repo, sync, dir, opts);
  } else {
    await pullViaBackup(api, site, dir, opts);
  }

  // Record what the slot runs, so `zinnector dev` and `zinnector check` match it.
  if (project) {
    const isWordPress = isWordPressSite(site);
    const wp = isWordPress
      ? await api.get<SiteWordPress>(`/v1/sites/${site.id}/wordpress`).catch(() => null)
      : null;
    const next: ProjectFile = {
      ...project.file,
      site: site.id,
      php: site.php_version || project.file.php,
      ...(isWordPress
        ? { wordpress: wp?.version && /^\d/.test(wp.version) ? wp.version : project.file.wordpress }
        : {}),
    };
    if (JSON.stringify(next) !== JSON.stringify(project.file) && !opts.dryRun) {
      writeProject(project.dir, next);
      log.dim(
        `  zinnector.json now records ${next.wordpress ? `php ${next.php}, wordpress ${next.wordpress}` : `php ${next.php ?? "—"}`}`,
      );
    }
  }
}

/* ── the git seam ─────────────────────────────────────────────────────────── */

async function pullViaGit(
  api: ZinnApi,
  site: Site,
  repo: SiteRepo,
  sync: SiteRepoSync,
  dir: string,
  opts: PullOptions,
): Promise<void> {
  if (sync.subdir) {
    log.dim(`  the repository holds only ${pc.bold(sync.subdir)} of the site — that is what syncs`);
  }

  // 1. Ask the platform to commit the site's CURRENT files into the repository.
  if (opts.dryRun) {
    log.step(
      `would ask the platform to sync ${site.primary_domain} → ${repo.full_name}, then fast-forward ${repo.branch}`,
    );
    return;
  }
  const spin = spinner(`syncing the live files into ${repo.full_name}`);
  let after: SiteRepoSync;
  try {
    after = await api.post<SiteRepoSync>(
      `/v1/sites/${site.id}/repo/sync/run`,
      {},
      { timeoutMs: 180_000 },
    );
  } catch (err) {
    spin.fail("the platform could not sync");
    throw err;
  }

  // 2. Held? Stop, name both sides, change nothing.
  if (after.state === "conflict" || after.state === "adopt") {
    spin.fail(`sync is ${pc.bold("held")} — nothing was pulled`);
    log.plain("");
    log.warn(
      after.state === "conflict"
        ? "the repository moved past the commit the platform last agreed with, AND the site has changes of its own"
        : "the repository has commits the site has never adopted",
    );
    if (after.conflict_commit)
      log.dim(`    repository commit  ${after.conflict_commit.slice(0, 12)}`);
    if (after.last_sync_note) log.dim(`    ${after.last_sync_note}`);
    log.plain("");
    log.dim("  Neither side is overwritten by this tool. Choose which one wins, then pull again.");
    throw new ZinnectorError({
      message: "two-way sync is waiting for a decision",
      remedy: `zinnector sync resolve ${site.id} --keep site   # or --keep repository`,
    });
  }
  if (after.state === "error") {
    spin.fail("the platform reported a sync error");
    throw new ZinnectorError({
      message: "the platform could not sync the site into its repository",
      detail: after.last_sync_note ?? undefined,
      remedy: `zinnector pull ${site.id} --via backup`,
    });
  }
  const latest = after.runs?.[0];
  spin.succeed(
    latest && latest.changed > 0
      ? `committed ${latest.changed} changed file${latest.changed === 1 ? "" : "s"} from the site`
      : "the repository already matched the site",
  );

  // 3. Fast-forward the local clone. Never over a dirty tree.
  const dirty = await dirtyPaths(dir);
  if (dirty.length > 0) {
    log.plain("");
    log.warn(
      `${dirty.length} uncommitted change${dirty.length === 1 ? "" : "s"} in this working copy — not touching it`,
    );
    for (const d of dirty.slice(0, 8)) log.dim(`    ${d}`);
    throw new ZinnectorError({
      message: "your working copy has uncommitted changes",
      detail:
        "Pulling over them would be a merge nobody asked for. Commit or stash, then pull again.",
      remedy: "git stash && zinnector pull && git stash pop",
    });
  }
  const fetch = await git(["fetch", "origin", repo.branch], dir, 300_000);
  if (fetch.code !== 0) {
    throw new ZinnectorError({
      message: `git fetch origin ${repo.branch} failed`,
      detail: (fetch.stderr || fetch.stdout).trim().slice(0, 800),
      remedy: `git fetch origin ${repo.branch}`,
    });
  }
  const before = (await git(["rev-parse", "HEAD"], dir, 15_000)).stdout.trim();
  const merge = await git(["merge", "--ff-only", `origin/${repo.branch}`], dir, 60_000);
  if (merge.code !== 0) {
    throw new ZinnectorError({
      message: `your branch has diverged from origin/${repo.branch}`,
      detail:
        "A fast-forward was refused, so nothing was changed. Your local commits and the platform's are both intact; merge or rebase them yourself.\n\n" +
        (merge.stderr || merge.stdout).trim().slice(0, 600),
      remedy: `git rebase origin/${repo.branch}`,
    });
  }
  const head = (await git(["rev-parse", "HEAD"], dir, 15_000)).stdout.trim();
  if (head === before) {
    log.ok(`already up to date ${pc.dim(head.slice(0, 12))}`);
  } else {
    const count = (
      await git(["rev-list", "--count", `${before}..${head}`], dir, 15_000)
    ).stdout.trim();
    log.ok(
      `fast-forwarded ${count} commit${count === "1" ? "" : "s"} ${pc.dim(`${before.slice(0, 8)} → ${head.slice(0, 8)}`)}`,
    );
  }
  notSynced({ seam: "git", subdir: sync.subdir, wordpress: isWordPressSite(site) });
}

/* ── the backup seam ──────────────────────────────────────────────────────── */

interface BackupState {
  backups: BackupRow[];
  can_backup: boolean;
  in_progress: boolean;
  on_demand_backups: boolean;
  on_demand_remaining?: number;
  unsupported_reason?: string;
}

async function pullViaBackup(
  api: ZinnApi,
  site: Site,
  dir: string,
  opts: PullOptions,
): Promise<void> {
  const maxAge = Number(opts.maxAge);
  if (!Number.isFinite(maxAge) || maxAge < 0) {
    throw new ZinnectorError({
      message: `“${opts.maxAge}” is not a number of hours`,
      remedy: "zinnector pull --max-age 24",
    });
  }

  // ⛔ W43-54 (D25032): the backup seam extracts `wp-content`, so for any other kind of site it
  // downloaded an archive and then refused it ("the archive holds no wp-content tree") — a
  // spent backup and a dead end. For those sites the git seam is the way down, and the
  // command that switches it on now exists.
  if (!isWordPressSite(site)) {
    throw new ZinnectorError({
      message: `${site.primary_domain || site.name} is a ${site.stack_type || "non-WordPress"} site, so there is no wp-content to take from a backup`,
      detail:
        "Pull a site like this through its repository: connect one, turn two-way sync on, and pull again — the platform commits the live files and your clone fast-forwards.",
      remedy: `zinnector sync on ${site.id} && zinnector pull ${site.id} --via git`,
    });
  }

  const state = await api.get<BackupState>(`/v1/sites/${site.id}/backups`);
  if (state.unsupported_reason) {
    throw new ZinnectorError({
      message: "this site's hosting cannot be exported as an archive",
      detail: `The platform reports: ${state.unsupported_reason}. There is no repository to pull from either, so there is no honest way to get the files down from here.`,
      remedy: "connect a repository to the site and turn on two-way sync (free)",
    });
  }

  let chosen = pickBackup(state.backups, { fresh: Boolean(opts.fresh), maxAgeHours: maxAge });
  if (chosen) {
    log.info(
      `using the backup taken ${pc.bold(String(chosen.finished_at).replace("T", " ").slice(0, 16))} ${pc.dim(`(${human(chosen.size_bytes)})`)}`,
    );
    log.dim("  --fresh takes a new one; --max-age changes how old is acceptable");
  } else {
    // ⛔⛔ **The older archive is the FALLBACK, not a dead end** (W43-95, measured on
    // production as the person this feature is for). This branch used to insist on taking a
    // fresh backup, and the `editor` role — the one the sharing screen tells an owner to give
    // a developer — holds `hosting.backup.export` and NOT `hosting.backup.manage`. A site
    // with five restorable backups, the newest 36.1 hours old against a 24-hour default,
    // therefore answered *"your account is not allowed to do that … ask the site's owner"*
    // and stopped. The archive the developer wanted was right there.
    //
    // ⭐ So: always find the newest restorable one first, and treat "take a fresh one" as an
    // improvement on it rather than a precondition. Every path below still says HOW OLD the
    // copy is — an unstated age is how somebody edits yesterday's theme believing it is
    // today's.
    const fallback = newestRestorable(state.backups);
    const canTakeOne = state.on_demand_backups && !opts.fresh ? true : state.on_demand_backups;

    if (!canTakeOne && !fallback) {
      throw new ZinnectorError({
        message: "this site has no restorable backup, and this plan cannot take one on demand",
        detail:
          "Nothing has been backed up successfully yet, so there is no archive to pull from. Connect a repository and turn on two-way sync, or ask the site's owner about on-demand backups.",
        remedy: `zinnector sync on ${site.id}`,
      });
    }

    if (canTakeOne) {
      if (opts.dryRun) {
        log.step(
          `would take a fresh backup, download it, and extract wp-content${opts.database ? " and the database" : ""}`,
        );
        return;
      }
      if (!opts.yes && isInteractive()) {
        const remaining = state.on_demand_remaining;
        const go = await confirm(
          `take a fresh backup now?${remaining !== undefined ? pc.dim(` (${remaining} on-demand backups left this period)`) : ""}`,
        );
        if (!go && !fallback)
          throw new ZinnectorError({
            message: "no backup taken",
            remedy: `zinnector pull ${site.id} --max-age 168`,
          });
        if (!go) chosen = useOlder(fallback!, "you declined a fresh backup");
      }
      if (!chosen) chosen = await takeOrFallBack(api, site, fallback, opts);
    } else {
      // The plan itself has no on-demand allowance, but an archive exists.
      chosen = useOlder(fallback!, "this plan cannot take a backup on demand");
    }
  }

  const cache = join(dir, CACHE_DIR, "pull");
  mkdirSync(cache, { recursive: true });

  // ⛔⛔ **An archive the platform calls RESTORABLE can still hold no document root, and
  // walking past it is the difference between a working pull and a dead end.** Measured on
  // production 2026-09-15: the newest restorable backup of a real shared site was 18 KB and
  // listed ONE entry — `dump.sql`, no `www/` at all — the empty-backup defect W43-54 found on
  // the fleet driver (`--ignore-failed-read` plus a `www` SYMLINK makes `tar` exit 0 over a
  // missing docroot). The driver refuses to produce one now, so no NEW backup can look like
  // this; the rows already in the table still do, and they are still flagged restorable.
  //
  // ⭐ So the candidate is a LIST, tried newest-first, and the reason for each skip is
  // printed. Bounded at three, because an unbounded walk over a site with a hundred broken
  // archives is a download loop nobody asked for — and because if three in a row hold no
  // files, the honest answer is that this site's backups are broken, not that the fourth
  // might work.
  //
  // ⛔ It is cheap for exactly the reason it is needed: an archive with no document root is
  // tiny by definition. The 18 KB one above cost 18 KB to rule out.
  // ⛔ `chosen` is non-null here by every path above: each branch either picked a row or
  // threw. The local binding says so once rather than asserting it at four use sites.
  const first = chosen;
  const candidates = [
    first,
    ...restorableNewestFirst(state.backups).filter((row) => row.id !== first.id),
  ].slice(0, 3);
  let archive = "";
  let plan: ArchivePlan | null = null;
  const rejected: string[] = [];

  for (const [index, candidate] of candidates.entries()) {
    // The download URL is a bearer credential for the archive: never logged, never kept.
    const grant = await downloadGrant(api, site.id, candidate.id);
    if (opts.dryRun) {
      log.step(
        `would download ${human(grant.size_bytes)} and extract wp-content${opts.database ? " and the database" : ""} into ${dir}`,
      );
      return;
    }
    const path = join(cache, `${candidate.id}.tar.gz`);
    await download(grant.url, path, grant.size_bytes);
    const entries = await tarList(path);
    const attempt = planArchive(entries, {
      full: Boolean(opts.full),
      uploads: opts.uploads,
      database: opts.database,
      liveConfig: Boolean(opts.liveConfig),
    });
    if (attempt) {
      archive = path;
      plan = attempt;
      chosen = candidate;
      if (index > 0) {
        log.ok(`using the backup taken ${humanAge(ageHours(candidate))} ago instead`);
      }
      break;
    }
    rejected.push(
      `${String(candidate.finished_at).replace("T", " ").slice(0, 16)} (${human(candidate.size_bytes)}, ${entries.length} entr${entries.length === 1 ? "y" : "ies"}, no document root)`,
    );
    if (index < candidates.length - 1) {
      log.warn(`that archive holds no wp-content tree — trying the one before it`);
    }
  }

  if (!plan) {
    throw new ZinnectorError({
      message: `none of this site's ${candidates.length} newest backups holds a wp-content tree`,
      detail:
        "Each was downloaded and listed, and none has a document root in it — so they are archives of a site's database with none of its files. That is a fault in the backups themselves, not in this command.\n\n" +
        rejected.map((row) => `  • ${row}`).join("\n") +
        "\n\nAsk the site's owner to take a fresh backup and check it, or pull through the site's repository instead.",
      remedy: `zinnector sync on ${site.id} && zinnector pull ${site.id} --via git`,
    });
  }

  if (opts.clean) {
    const target = join(dir, "wp-content");
    if (existsSync(target)) {
      const go =
        opts.yes || !isInteractive() ? true : await confirm(`delete ${target} first?`, false);
      if (go) {
        const { rmSync } = await import("node:fs");
        rmSync(target, { recursive: true, force: true });
        log.step("emptied wp-content");
      }
    }
  }

  const listFile = join(cache, TAKE_LIST);
  writeFileSync(listFile, plan.take.join("\n") + "\n");
  const spin = spinner(`extracting ${plan.take.length} files`);
  const code = await tarExtract(archive, dir, plan, listFile);
  if (code !== 0) {
    spin.fail("tar failed");
    throw new ZinnectorError({
      message: "the archive could not be extracted",
      detail: `tar exited ${code}. The archive is kept at ${archive}.`,
      remedy: `tar -xzf ${archive} -C ${dir} --strip-components=${plan.strip} -T ${listFile}`,
    });
  }
  spin.succeed(
    `extracted ${plan.take.length} files into ${pc.bold(join(dir, plan.docroot ? "" : ""))}`,
  );
  const database = await extractDatabase(archive, dir, plan, chosen);
  ensureGitignore(dir);
  report(plan, database);
  notSynced({ seam: "backup", subdir: "", plan, database, wordpress: true });
  log.dim(`  the archive is cached at ${archive}; delete .zinnector/ whenever you like`);
}

/**
 * Use an archive that is older than `--max-age`, and SAY SO.
 *
 * ⛔ The reason is printed rather than implied. "Using the backup taken 2 days ago" with no
 * explanation reads as a bug; "this plan cannot take a backup on demand, so using the one
 * from 2 days ago" is a fact the developer can act on — by asking the owner, or by not
 * caring, which is usually the right answer.
 */
function useOlder(row: BackupRow, why: string): BackupRow {
  const hours = ageHours(row);
  log.warn(`${why} — using the newest one instead, taken ${humanAge(hours)} ago`);
  log.dim("  --max-age changes the window; --fresh takes a new one if your role may.");
  return row;
}

/**
 * Take a fresh backup — and fall back to an existing one if the platform refuses.
 *
 * ⛔⛔ **A 403 here is not the developer's problem to solve and must not end the command.**
 * `hosting.backup.manage` is what taking a backup needs, and a per-site EDITOR deliberately
 * does not hold it (W40-DEVTOOL: they may read a site out, never overwrite it). Before
 * W43-95 that refusal propagated, and a developer who had been given a site correctly, by an
 * owner who had done everything right, was told *"your account is not allowed to do that"*
 * about a site they had every right to pull.
 *
 * ⛔ **Only a PERMISSION refusal falls back.** A 409 (one already running), a 422 (the plan's
 * allowance is spent) or a 5xx are different conditions with different remedies, and
 * swallowing them into "use an old one" would hide a backup system that is failing. The
 * status is read, not the message.
 */
async function takeOrFallBack(
  api: ZinnApi,
  site: Site,
  fallback: BackupRow | null,
  opts: PullOptions,
): Promise<BackupRow> {
  try {
    return await takeAndWait(api, site);
  } catch (err) {
    const refused = err instanceof ApiError && (err.status === 403 || err.status === 401);
    if (!refused || !fallback) throw err;
    log.warn("your role may read this site out, but not take a new backup of it");
    return useOlder(fallback, `a fresh backup was refused${opts.fresh ? " (--fresh)" : ""}`);
  }
}

/** "3 hours" / "2 days" — the age, in the unit a person would use. */
function humanAge(hours: number): string {
  if (hours < 1) return "less than an hour";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} days`;
}

async function takeAndWait(api: ZinnApi, site: Site): Promise<BackupRow> {
  const spin = spinner("taking a backup");
  const started = Date.now();
  const before = new Set(
    (await api.get<BackupState>(`/v1/sites/${site.id}/backups`)).backups.map((b) => b.id),
  );
  await api.post<BackupState>(`/v1/sites/${site.id}/backups`, {});
  const deadline = started + 30 * 60_000;
  while (Date.now() < deadline) {
    await sleep(5000);
    const state = await api
      .request<BackupState>(`/v1/sites/${site.id}/backups`, { noRetry: true })
      .catch(() => null);
    if (!state) continue;
    const mine = state.backups.filter((b) => !before.has(b.id));
    const done = mine.find((b) => b.restorable);
    if (done) {
      spin.succeed(`backup taken ${pc.dim(`${Math.round((Date.now() - started) / 1000)}s`)}`);
      return done;
    }
    const failed = mine.find((b) => b.status === "failed");
    if (failed) {
      spin.fail("the backup failed");
      throw new ZinnectorError({
        message: "the platform could not take a backup of this site",
        detail: (failed as { message?: string }).message ?? undefined,
        remedy: `zinnector backup list ${site.id}`,
      });
    }
    const running = mine[0];
    spin.update(
      `taking a backup ${pc.dim(`(${running?.status ?? "queued"}, ${Math.round((Date.now() - started) / 1000)}s)`)}`,
    );
  }
  spin.fail("still running after 30 minutes");
  throw new ZinnectorError({
    message: "the backup is taking longer than 30 minutes",
    detail:
      "It is still running on the platform. Re-run pull later and it will be used as the latest backup.",
    remedy: `zinnector backup list ${site.id}`,
  });
}

interface DownloadGrant {
  url: string;
  expires_at: string;
  size_bytes: number;
}

/**
 * Ask for a backup's download grant, waiting while an INCREMENTAL's complete archive is
 * assembled (`202 {status: "preparing"}`, docs/349 §8). ⛔ An incremental's own object is one
 * night's delta; the engine never hands it out, and this never settles for less than a grant.
 */
async function downloadGrant(
  api: ZinnApi,
  siteId: string,
  backupId: string,
): Promise<DownloadGrant> {
  const deadline = Date.now() + 20 * 60 * 1000;
  let spin: ReturnType<typeof spinner> | null = null;
  for (;;) {
    const answer = await api.post<DownloadGrant | { status: string; retry_after_seconds: number }>(
      `/v1/sites/${siteId}/backups/${backupId}/download`,
      {},
    );
    if (!("status" in answer) || answer.status !== "preparing") {
      spin?.succeed("archive assembled");
      return answer as DownloadGrant;
    }
    spin ??= spinner("assembling the complete archive from the backup chain");
    if (Date.now() > deadline) {
      spin.fail("still assembling");
      throw new Error("the backup archive is still being assembled; run the command again shortly");
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(1, answer.retry_after_seconds) * 1000),
    );
  }
}

async function download(url: string, to: string, size: number): Promise<void> {
  const spin = spinner(`downloading ${human(size)}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    spin.fail("download refused");
    throw new ZinnectorError({
      message: `the archive download answered ${res.status}`,
      detail: "The signed link may have expired. Run pull again for a fresh one.",
      remedy: "zinnector pull",
    });
  }
  let got = 0;
  const body = Readable.fromWeb(res.body as never);
  body.on("data", (chunk: Buffer) => {
    got += chunk.length;
    if (size > 0) spin.update(`downloading ${human(got)} of ${human(size)}`);
  });
  await pipeline(body, createWriteStream(to));
  spin.succeed(`downloaded ${human(got)}`);
}

function tarList(archive: string): Promise<string[]> {
  return new Promise((resolveList, reject) => {
    const child = spawn("tar", ["-tzf", archive], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.once("error", () =>
      reject(
        new ZinnectorError({
          message: "tar is not installed, or not on your PATH",
          detail:
            "Extracting a site archive needs the tar command (it ships with macOS, Linux and Windows 10+).",
          remedy: "https://www.gnu.org/software/tar/",
        }),
      ),
    );
    child.once("exit", (code) => {
      if (code !== 0) {
        reject(
          new ZinnectorError({
            message: "tar could not read the archive",
            detail: err.trim().slice(0, 600),
            remedy: `tar -tzf ${archive}`,
          }),
        );
        return;
      }
      resolveList(
        out
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
      );
    });
  });
}

function tarExtract(
  archive: string,
  dir: string,
  plan: ArchivePlan,
  listFile: string,
): Promise<number> {
  return new Promise((resolveCode) => {
    const args = ["-xzf", archive, "-C", dir, `--strip-components=${plan.strip}`, "-T", listFile];
    const child = spawn("tar", args, { stdio: ["ignore", "ignore", "pipe"], shell: false });
    let err = "";
    child.stderr.on("data", (d) => (err += String(d)));
    child.once("error", () => resolveCode(127));
    child.once("exit", (code) => {
      if (code !== 0 && err.trim()) log.dim(err.trim().slice(0, 600));
      resolveCode(code ?? 1);
    });
  });
}

/* ── the database ─────────────────────────────────────────────────────────── */

/** Where the dump lands. Deliberately the project root, and deliberately git-ignored. */
export const DATABASE_FILE = "database.sql";

/**
 * Take the site's database out of the archive we have already downloaded.
 *
 * ⛔⛔ **Its own `tar` call, not an entry in the take list**, because the take list is
 * extracted with `--strip-components` relative to the document root and the dump lives
 * outside it. `-O` streams the member to stdout so the file lands under the name this CLI
 * chose rather than whatever the archive writer happened to call it — a developer who has
 * to guess between `dump.sql`, `backup.sql` and `sitename-2026-09-15.sql` does not have a
 * workflow, and `zinnector dev` would have nothing fixed to look for.
 *
 * ⛔ **Returns a reason, never silence.** Four different things can leave a project with no
 * `database.sql` — the customer passed `--no-database`, the archive has no dump, the backup
 * row says it carries none, or `tar` failed — and a developer staring at an empty WordPress
 * needs to know which. §2.44: the absence must not be the reassuring value.
 *
 * ⛔ **Failure here is reported and is NOT fatal.** The files really did extract; throwing
 * now would leave a project that is half-populated and a command that reported an error, so
 * the developer would re-run it and pay for the download again to fix the smaller half.
 */
export interface DatabaseOutcome {
  /** The file written, relative to the project. `null` when nothing was written. */
  file: string | null;
  /** Machine reason, for the report. */
  reason: "written" | "opted-out" | "not-in-archive" | "backup-has-none" | "failed";
  bytes?: number;
  detail?: string;
}

export async function extractDatabase(
  archive: string,
  dir: string,
  plan: ArchivePlan,
  backup: Pick<BackupRow, "has_database">,
): Promise<DatabaseOutcome> {
  if (plan.database === null) {
    // ⛔ Three distinct causes, told apart rather than collapsed. `has_database === false`
    // is the platform stating the archive carries none; `null` is *not recorded*, which is
    // never reported as "none" (the tri-state the engine keeps for exactly this reason).
    const optedOut = plan.skipped.some((entry) => entry.reason === "database");
    if (optedOut) return { file: null, reason: "opted-out" };
    if (backup.has_database === false) return { file: null, reason: "backup-has-none" };
    return { file: null, reason: "not-in-archive" };
  }

  const target = join(dir, DATABASE_FILE);
  const gzipped = plan.database.endsWith(".gz");
  const spin = spinner("extracting the database");
  try {
    const bytes = await tarMemberToFile(archive, plan.database, target, gzipped);
    // ⛔ A dump that exists and is EMPTY is the dangerous state, not a harmless one: it
    // imports successfully over a working database and leaves a site with no content and a
    // command that reported success. The engine's own `has_database` is documented as
    // "present AND non-empty" for this reason; the client checks it too rather than
    // trusting a field it did not compute.
    if (bytes === 0) {
      spin.fail("the database dump in the archive is empty");
      const { rmSync } = await import("node:fs");
      rmSync(target, { force: true });
      return {
        file: null,
        reason: "failed",
        detail:
          "The archive's dump is zero bytes. Importing it would succeed and leave you an empty site, so it was not written. Take a fresh backup (--fresh) and pull again.",
      };
    }
    spin.succeed(`database written to ${pc.bold(DATABASE_FILE)} ${pc.dim(`(${human(bytes)})`)}`);
    return { file: DATABASE_FILE, reason: "written", bytes };
  } catch (err) {
    spin.fail("the database could not be extracted");
    return {
      file: null,
      reason: "failed",
      detail: err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400),
    };
  }
}

/** Stream one member of a tarball to a file, gunzipping it if it is itself gzipped. */
function tarMemberToFile(
  archive: string,
  member: string,
  to: string,
  gzipped: boolean,
): Promise<number> {
  return new Promise((resolveBytes, reject) => {
    const child = spawn("tar", ["-xzOf", archive, member], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let err = "";
    child.stderr.on("data", (d) => (err += String(d)));
    child.once("error", () => reject(new Error("tar is not installed, or not on your PATH")));

    let bytes = 0;
    const out = createWriteStream(to);
    const counted = new Transform({
      transform(chunk, _enc, done) {
        bytes += chunk.length;
        done(null, chunk);
      },
    });
    // ⛔ The `.sql.gz` case is a member that is gzipped INSIDE a gzipped archive, so `-z`
    // has already undone the outer layer and exactly one gunzip remains. Two would fail
    // with a confusing "not in gzip format"; none would write a binary file called
    // `database.sql` that every importer refuses.
    const stages = gzipped
      ? [child.stdout, createGunzip(), counted, out]
      : [child.stdout, counted, out];
    pipeline(stages as never)
      .then(() => {
        if (err.trim()) log.dim(`  ${err.trim().slice(0, 300)}`);
        resolveBytes(bytes);
      })
      .catch((cause: unknown) =>
        reject(new Error(err.trim() || (cause instanceof Error ? cause.message : String(cause)))),
      );
  });
}

/* ── the honest report ────────────────────────────────────────────────────── */

function report(plan: ArchivePlan, database: DatabaseOutcome): void {
  const counts = skippedByReason(plan);
  log.plain("");
  table([
    ["pulled", `${plan.take.length} files under wp-content`],
    ...(database.file
      ? ([["pulled", `the database → ${database.file} (${human(database.bytes ?? 0)})`]] as [
          string,
          string,
        ][])
      : []),
    ...(counts.uploads ? [["left behind", `${counts.uploads} media files (--no-uploads)`]] : []),
    ...(counts.core
      ? [["left behind", `${counts.core} WordPress core files (--full to take them)`]]
      : []),
  ]);
  if (database.detail) log.warn(database.detail);
}

/**
 * The same list on every run, whichever seam — so nobody reads "pulled" as "copied".
 */
function notSynced(info: {
  seam: Seam;
  subdir: string;
  plan?: ArchivePlan;
  database?: DatabaseOutcome;
  wordpress: boolean;
}): void {
  log.plain("");
  log.info(pc.bold("not synced, and why"));
  // ⛔⛔ This list said "database — the site's is not copied" on EVERY run, and once the
  // dump started coming down that sentence became the most misleading line the command
  // prints: a developer who had just been handed `database.sql` would be told, underneath
  // it, that they had not been. A fixed honesty list stops being honest the moment the
  // behaviour it describes becomes conditional — so the row is now computed from what this
  // run actually did, and the git seam (which really cannot carry a database) keeps saying
  // so.
  const rows: [string, string][] = info.wordpress
    ? [
        ...(info.database?.file
          ? []
          : ([["database", databaseWhyNot(info.seam, info.database)]] as [string, string][])),
        ["offloaded media", "objects in storage are not in the site's files"],
      ]
    : [["databases", "a site's database is never copied into its repository"]];
  if (info.seam === "backup") {
    rows.push(["wp-config.php", "holds the live database credentials (--live-config to write it)"]);
    if (
      !info.plan ||
      skippedByReason(info.plan).core > 0 ||
      !info.plan.take.some((p) => /wp-includes\//.test(p))
    ) {
      rows.push([
        "WordPress core",
        "the runtime supplies the version the slot runs (--full to take it)",
      ]);
    }
  } else {
    rows.push([
      "anything outside the repository",
      info.subdir ? `only ${info.subdir} syncs` : "only what the platform commits syncs",
    ]);
  }
  for (const [what, why] of rows) log.plain(`  ${pc.dim("✖")} ${what.padEnd(28)} ${pc.dim(why)}`);
  log.plain("");
  log.step(
    `next: ${pc.cyan(info.wordpress ? "zinnector dev" : "edit, commit, then zinnector push")}`,
  );
  if (info.database?.file) {
    log.dim(`  ${pc.cyan("zinnector dev")} imports ${info.database.file} on first start`);
  }
}

/** Why this run has no `database.sql` — one sentence per distinguishable cause (§2.44). */
function databaseWhyNot(seam: Seam, outcome: DatabaseOutcome | undefined): string {
  if (seam === "git") return "a repository holds files; the database comes down with --via backup";
  switch (outcome?.reason) {
    case "opted-out":
      return "left behind by --no-database";
    case "backup-has-none":
      return "the platform reports this backup carries no database";
    case "failed":
      return "it could not be extracted from the archive — see above";
    default:
      return "this archive holds no database dump";
  }
}

/* ── small helpers ────────────────────────────────────────────────────────── */

function cloneUrl(repo: SiteRepo): string {
  return repo.provider === "gitlab"
    ? `https://gitlab.com/${repo.full_name}.git`
    : `https://github.com/${repo.full_name}.git`;
}

/** A site whose files are a WordPress install — the only shape the backup seam understands. */
export function isWordPressSite(site: Pick<Site, "stack_type">): boolean {
  return (site.stack_type || "wordpress") === "wordpress";
}

export function safeDirName(name: string): string {
  return (
    basename(name)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "site"
  );
}

function ensureGitignore(dir: string): void {
  const path = join(dir, ".gitignore");
  // ⛔⛔ `database.sql` is git-ignored in the same breath as it is written, never as a
  // follow-up. It is a live site's database: real people's names, addresses and orders. A
  // developer who runs `git add -A` before anyone remembers to ignore it has published a
  // customer's personal data to a repository, and the remedy for that is not a later commit
  // — the objects are already in the history and, if it was pushed, on somebody else's
  // servers. `wp-config.php` is ignored here for the smaller version of the same reason.
  const wanted = [`${CACHE_DIR}/`, "wp-config.php", "database.sql", "database.sql.gz"];
  let current = "";
  try {
    current = readFileSync(path, "utf8");
  } catch {
    /* none yet */
  }
  const missing = wanted.filter((w) => !current.split("\n").some((l) => l.trim() === w));
  if (missing.length === 0) return;
  writeFileSync(
    path,
    (
      current.trimEnd() +
      (current ? "\n\n" : "") +
      "# Zinnector\n" +
      missing.join("\n") +
      "\n"
    ).replace(/^\n+/, ""),
  );
}

function human(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(1)} GB`;
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  if (bytes >= 1 << 10) return `${Math.round(bytes / (1 << 10))} KB`;
  return `${bytes} B`;
}

export { ApiError };
