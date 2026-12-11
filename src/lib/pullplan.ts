/**
 * The decisions `zinnector pull` makes, as pure functions of plain data — so they can be
 * tested without a platform, an archive or a network.
 *
 * ── Two seams, and why the CLI builds no third ───────────────────────────────
 * The estate already moves a site's files in two honest ways (CLAUDE.md §2.6 — no second
 * transport for a thing that has one):
 *
 *   git     two-way sync (docs/132 §5). The platform commits the site's document root into
 *           the customer's OWN repository; `pull` asks for that commit and fast-forwards
 *           the local clone. Exact, incremental, and it already carries the discipline
 *           the RepoSyncCard has: a HELD sync (`conflict` / `adopt`) stops here too, with
 *           both commits named, and nothing is overwritten on either side.
 *   backup  the export the platform sells as "your data is yours" (`downloadSiteBackup`).
 *           A complete archive of the document root plus a database dump; `pull` takes
 *           the `wp-content` tree out of it, and — since W43-95 — the dump as well.
 *
 * ⛔⛔ **The database was in the archive the whole time and was being deleted on arrival.**
 * Until W43-95 the dump landed in `skipped` with the reason `"database"`, the help text
 * said *"✖ the database — the local playground has its own"*, and a developer who had been
 * given a site had no way to get its content at all: they could pull the theme they were
 * hired to change and then had to look at it against an empty WordPress. Nothing was
 * missing from the platform — the bytes were on the developer's own disk, inside the
 * archive `pull` had just downloaded, and the CLI threw them away. The owner's ruling of
 * 2026-09-15 is that a developer pull includes files **and** the database; the cost of
 * honouring it is one extra `tar` call over a file that is already local.
 *
 * `auto` picks git when the site syncs to a repository and the project is a clone of it,
 * and backup otherwise. A site with no repository is the common case on this estate.
 */

export type Seam = "git" | "backup";

export interface RepoFacts {
  /** `GET /v1/sites/{id}/repo` answered — the site deploys from a repository. */
  connected: boolean;
  /** `GET /v1/sites/{id}/repo/sync`: the customer connected their OWN account. */
  available: boolean;
  /** …and two-way sync is switched on. */
  enabled: boolean;
  /** The local project is a git clone whose `origin` is that repository. */
  localCloneMatches: boolean;
}

export interface SeamChoice {
  seam: Seam;
  /** One sentence for the person: why this seam and not the other. */
  because: string;
}

export function chooseSeam(requested: Seam | "auto", repo: RepoFacts): SeamChoice {
  if (requested === "git") {
    return { seam: "git", because: "--via git" };
  }
  if (requested === "backup") {
    return { seam: "backup", because: "--via backup" };
  }
  if (!repo.connected) {
    return { seam: "backup", because: "this site deploys from no repository" };
  }
  if (!repo.available) {
    return {
      seam: "backup",
      because:
        "the site has a repository, but two-way sync needs the owner's own GitHub account connected (it is free)",
    };
  }
  if (!repo.enabled) {
    return { seam: "backup", because: "two-way sync is switched off for this site" };
  }
  if (!repo.localCloneMatches) {
    return {
      seam: "backup",
      because:
        "this directory is not a clone of the site's repository — `zinnector clone` makes one",
    };
  }
  return { seam: "git", because: "the site syncs to its repository and this is a clone of it" };
}

/**
 * Which entries of a backup archive land where.
 *
 * The archive's own layout is not assumed: a fleet backup is `dump.sql` + `www/…`, an
 * external-channel one may root the tree elsewhere. The document root INSIDE the archive is
 * found by locating `wp-content/` (the one directory every WordPress site has), and every
 * decision below is relative to it.
 */
export interface ArchivePlan {
  /** The path prefix inside the archive that is the document root (`www/`, or empty). */
  docroot: string;
  /**
   * The archive entry that is the site's database dump, or `null`.
   *
   * ⛔ **Its own field rather than a member of `take`.** Everything in `take` is extracted
   * with `--strip-components=${strip}` relative to the document root; the fleet layout puts
   * `dump.sql` BESIDE `www/`, i.e. outside it, so stripping the docroot's components off it
   * lands it somewhere arbitrary or drops it entirely. It is extracted by its own `tar`
   * call, to a name this CLI chooses, and that is why it is modelled separately.
   *
   * `null` means one of two different things and the caller must not collapse them: either
   * the archive has no dump, or `--no-database` was passed — `skipped` carries the reason.
   */
  database: string | null;
  /** Entries to extract, as archive paths. */
  take: string[];
  /** Entries deliberately left in the archive, with the reason, for the report. */
  skipped: { path: string; reason: SkipReason }[];
  /** `--strip-components` to apply so `docroot` maps onto the project root. */
  strip: number;
}

export type SkipReason = "database" | "core" | "live-config" | "uploads" | "outside-docroot";

export interface PlanOptions {
  /** Pull the whole document root, WordPress core included. Default: `wp-content` only. */
  full: boolean;
  /** Include `wp-content/uploads` (media). Default true. */
  uploads: boolean;
  /** Write the site's `wp-config.php`. Default false — it holds LIVE database credentials. */
  liveConfig: boolean;
  /**
   * Take the database dump out of the archive too. Default true (owner ruling, 2026-09-15).
   *
   * ⚠️ **A site's database holds its visitors' personal data** — commenter names and email
   * addresses, WooCommerce orders and delivery addresses, form submissions, user accounts.
   * That is why the site's owner is told what this role can do at the moment they share the
   * site, and why every archive that carries a database is recorded in their audit log the
   * moment the download credential is minted. It is not why the CLI would refuse: the
   * person running it has been given the site.
   */
  database: boolean;
}

const CORE_TOP_LEVEL = new Set([
  "wp-admin",
  "wp-includes",
  "index.php",
  "wp-activate.php",
  "wp-blog-header.php",
  "wp-comments-post.php",
  "wp-config-sample.php",
  "wp-cron.php",
  "wp-links-opml.php",
  "wp-load.php",
  "wp-login.php",
  "wp-mail.php",
  "wp-settings.php",
  "wp-signup.php",
  "wp-trackback.php",
  "xmlrpc.php",
  "license.txt",
  "readme.html",
]);

export function findDocroot(entries: readonly string[]): string | null {
  // The shortest prefix that has `wp-content/` directly under it.
  let best: string | null = null;
  for (const raw of entries) {
    const entry = raw.replace(/^\.\//, "");
    const at = entry.indexOf("wp-content/");
    if (at < 0) continue;
    if (at > 0 && entry[at - 1] !== "/") continue;
    const prefix = entry.slice(0, at);
    if (best === null || prefix.length < best.length) best = prefix;
  }
  return best;
}

/**
 * The archive entry that is the site's database dump, or `null`.
 *
 * ⭐ **Deliberately not "the first `.sql` I see".** A WordPress site's own `wp-content`
 * routinely holds `.sql` files that are NOT the site's database — a plugin's schema
 * fixture, a migration tool's leftovers, a backup plugin's own export from six months ago.
 * Handing one of those to a developer as "your site's database" is worse than handing them
 * nothing, because it imports successfully and looks like the site with the content
 * missing. So the search is confined to entries OUTSIDE the document root, which is where
 * the platform's own archive writer puts `dump.sql` and where nothing a site author
 * controls can appear.
 *
 * ⚠️ When several qualify, the shallowest wins and a tie is broken by name, so the answer
 * is the same on two runs over the same archive. A `tar` listing's order is the order the
 * archive was written in and is not a contract.
 */
export function findDatabaseDump(entries: readonly string[], docroot: string): string | null {
  const outside = entries
    .map((raw) => raw.replace(/^\.\//, ""))
    .filter((entry) => !entry.endsWith("/") && !entry.startsWith(docroot))
    .filter((entry) => /\.sql(\.gz)?$/.test(entry))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return outside[0] ?? null;
}

export function planArchive(entries: readonly string[], opts: PlanOptions): ArchivePlan | null {
  const docroot = findDocroot(entries);
  if (docroot === null) return null;
  const strip = docroot === "" ? 0 : docroot.split("/").filter(Boolean).length;
  const dump = findDatabaseDump(entries, docroot);
  const database = opts.database ? dump : null;
  const take: string[] = [];
  const skipped: ArchivePlan["skipped"] = [];

  for (const raw of entries) {
    const entry = raw.replace(/^\.\//, "");
    if (entry.endsWith("/")) continue; // directories come with their files
    if (entry === database) continue; // taken, by its own tar call — see ArchivePlan.database
    if (!entry.startsWith(docroot)) {
      skipped.push({
        path: entry,
        reason: entry === dump ? "database" : "outside-docroot",
      });
      continue;
    }
    const rel = entry.slice(docroot.length);
    const top = rel.split("/")[0] ?? "";
    if (rel === "wp-config.php" && !opts.liveConfig) {
      skipped.push({ path: entry, reason: "live-config" });
      continue;
    }
    if (rel.startsWith("wp-content/uploads/") && !opts.uploads) {
      skipped.push({ path: entry, reason: "uploads" });
      continue;
    }
    if (!opts.full && top !== "wp-content") {
      skipped.push({ path: entry, reason: CORE_TOP_LEVEL.has(top) ? "core" : "outside-docroot" });
      continue;
    }
    take.push(entry);
  }
  return { docroot, database, take, skipped, strip };
}

/** Count the skipped entries per reason, for the report — never a bare total. */
export function skippedByReason(plan: ArchivePlan): Record<SkipReason, number> {
  const out: Record<SkipReason, number> = {
    database: 0,
    core: 0,
    "live-config": 0,
    uploads: 0,
    "outside-docroot": 0,
  };
  for (const s of plan.skipped) out[s.reason] += 1;
  return out;
}

/**
 * Pick the backup to download: the newest restorable one within `maxAgeHours`, unless a
 * fresh one was asked for. Returns null when a new backup must be taken.
 */
export interface BackupRow {
  id: string;
  status: string;
  restorable: boolean;
  finished_at: string | null;
  created_at: string;
  size_bytes: number;
  has_database?: boolean | null;
}

export function pickBackup(
  rows: readonly BackupRow[],
  opts: { fresh: boolean; maxAgeHours: number; now?: number },
): BackupRow | null {
  if (opts.fresh) return null;
  const newest = newestRestorable(rows);
  if (!newest || !newest.finished_at) return null;
  const now = opts.now ?? Date.now();
  const ageHours = (now - new Date(newest.finished_at).getTime()) / 3_600_000;
  return ageHours <= opts.maxAgeHours ? newest : null;
}

/**
 * The newest restorable backup, **whatever its age** — the fallback when no new one can be
 * taken.
 *
 * ⛔⛔ **Why this exists, measured on production 2026-09-15 by walking the product as the
 * person it is for.** A site shared with a developer had five restorable backups, the newest
 * 36.1 hours old, against `--max-age`'s 24-hour default. `pickBackup` correctly returned
 * `null`, `pull` moved on to *take* a fresh backup — and the `editor` role, which is the role
 * the sharing screen tells an owner to give a developer, holds `hosting.backup.export` and
 * NOT `hosting.backup.manage`. So the command died with *"your account is not allowed to do
 * that … ask the site's owner"*, having been handed a perfectly good archive it declined to
 * look at. The developer's conclusion is *"I do not have access"*; the truth is *"the backup
 * is twelve hours older than a default nobody chose"*.
 *
 * ⭐ The fallback is the honest resolution and it needs no new permission: a 36-hour-old copy
 * of a site is what a developer is asking for. What it must NOT do is be silent — the age is
 * printed, every time, so nobody edits yesterday's theme believing it is today's.
 *
 * ⛔ Ordering is by `finished_at` and ties are broken by `id`, so two backups that finished
 * in the same second pick the same one on two runs. A list's order from an API is not a
 * contract.
 */
export function newestRestorable(rows: readonly BackupRow[]): BackupRow | null {
  return restorableNewestFirst(rows)[0] ?? null;
}

/**
 * Every restorable archive, newest first — the candidate list `pull` walks.
 *
 * ⛔⛔ It walks rather than taking the first because **an archive the platform calls
 * restorable can still hold no document root**. Measured on production 2026-09-15: the newest
 * restorable backup of a real shared site was 18 KB and listed ONE entry — `dump.sql`, no
 * `www/` — which is W43-54's empty-backup defect (`--ignore-failed-read` plus a `www` SYMLINK
 * lets `tar` exit 0 over a missing docroot). The fleet driver refuses to produce one now; the
 * rows already in the table are still flagged restorable and always will be.
 */
export function restorableNewestFirst(rows: readonly BackupRow[]): BackupRow[] {
  return rows
    .filter((r) => r.restorable && r.finished_at)
    .sort(
      (a, b) =>
        String(b.finished_at).localeCompare(String(a.finished_at)) || a.id.localeCompare(b.id),
    );
}

/** Whole hours since a backup finished, for the sentence that names its age. */
export function ageHours(row: BackupRow, now: number = Date.now()): number {
  if (!row.finished_at) return 0;
  return Math.max(0, Math.round((now - new Date(row.finished_at).getTime()) / 3_600_000));
}
