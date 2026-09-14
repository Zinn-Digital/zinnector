import type { Command } from "commander";
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZinnApi, sleep } from "../lib/api.js";
import { ZinnectorError, ApiError } from "../lib/errors.js";
import { dirtyPaths, git, originUrl, parseRemote } from "../lib/git.js";
import { findProject, writeProject, type LoadedProject, type ProjectFile } from "../lib/project.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import {
  chooseSeam,
  pickBackup,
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
 * the site. The database is not pulled (the local playground has its own), media that has
 * been offloaded to object storage is not in any archive, `wp-config.php` is left behind on
 * purpose because it holds the LIVE database credentials, and WordPress core is supplied by
 * the runtime at the version the slot runs. What comes down is `wp-content` — the themes,
 * plugins, mu-plugins, languages and (by default) uploads that are actually yours to work
 * on — into the same `wp-content`-shaped project `zinnector new` creates, so `zinnector dev`
 * serves it in the next breath. Every run prints the same list, with counts.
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
  ✖ the database            ${pc.dim("the local playground has its own")}
  ✖ offloaded media         ${pc.dim("objects in storage are not in any archive")}
  ✖ wp-config.php           ${pc.dim("live credentials; --live-config if you really need it")}
  ✖ WordPress core          ${pc.dim("the runtime supplies the slot's version; --full to take it")}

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
    if (!state.on_demand_backups) {
      throw new ZinnectorError({
        message: "no recent backup, and this plan cannot take one on demand",
        detail:
          "The newest restorable backup is older than the --max-age window (or there is none). Raise --max-age to use it, or ask the site's owner about on-demand backups.",
        remedy: `zinnector pull ${site.id} --max-age 168`,
      });
    }
    if (opts.dryRun) {
      log.step("would take a fresh backup, download it, and extract wp-content");
      return;
    }
    if (!opts.yes && isInteractive()) {
      const remaining = state.on_demand_remaining;
      const go = await confirm(
        `take a fresh backup now?${remaining !== undefined ? pc.dim(` (${remaining} on-demand backups left this period)`) : ""}`,
      );
      if (!go)
        throw new ZinnectorError({
          message: "no backup taken",
          remedy: `zinnector pull ${site.id} --max-age 168`,
        });
    }
    chosen = await takeAndWait(api, site);
  }

  // The download URL is a bearer credential for the archive: never logged, never kept.
  const grant = await api.post<{ url: string; expires_at: string; size_bytes: number }>(
    `/v1/sites/${site.id}/backups/${chosen.id}/download`,
    {},
  );
  const cache = join(dir, CACHE_DIR, "pull");
  mkdirSync(cache, { recursive: true });
  const archive = join(cache, `${chosen.id}.tar.gz`);
  if (opts.dryRun) {
    log.step(`would download ${human(grant.size_bytes)} and extract wp-content into ${dir}`);
    return;
  }
  await download(grant.url, archive, grant.size_bytes);

  // Plan from the archive's own listing; the layout is read, never assumed.
  const entries = await tarList(archive);
  const plan = planArchive(entries, {
    full: Boolean(opts.full),
    uploads: opts.uploads,
    liveConfig: Boolean(opts.liveConfig),
  });
  if (!plan) {
    throw new ZinnectorError({
      message: "the archive holds no wp-content tree",
      detail: `${entries.length} entries were listed and none is under a wp-content/ directory, so this does not look like a WordPress site's files.`,
      remedy: `tar -tzf ${archive} | head`,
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
  ensureGitignore(dir);
  report(plan);
  notSynced({ seam: "backup", subdir: "", plan, wordpress: true });
  log.dim(`  the archive is cached at ${archive}; delete .zinnector/ whenever you like`);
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

/* ── the honest report ────────────────────────────────────────────────────── */

function report(plan: ArchivePlan): void {
  const counts = skippedByReason(plan);
  log.plain("");
  table([
    ["pulled", `${plan.take.length} files under wp-content`],
    ...(counts.uploads ? [["left behind", `${counts.uploads} media files (--no-uploads)`]] : []),
    ...(counts.core
      ? [["left behind", `${counts.core} WordPress core files (--full to take them)`]]
      : []),
  ]);
}

/**
 * The same list on every run, whichever seam — so nobody reads "pulled" as "copied".
 */
function notSynced(info: {
  seam: Seam;
  subdir: string;
  plan?: ArchivePlan;
  wordpress: boolean;
}): void {
  log.plain("");
  log.info(pc.bold("not synced, and why"));
  const rows: [string, string][] = info.wordpress
    ? [
        ["database", "the local playground has its own; the site's is not copied"],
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
  const wanted = [`${CACHE_DIR}/`, "wp-config.php"];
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
