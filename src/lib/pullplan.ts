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
 *           the `wp-content` tree out of it and discards the rest — honestly, and saying so.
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

export function planArchive(entries: readonly string[], opts: PlanOptions): ArchivePlan | null {
  const docroot = findDocroot(entries);
  if (docroot === null) return null;
  const strip = docroot === "" ? 0 : docroot.split("/").filter(Boolean).length;
  const take: string[] = [];
  const skipped: ArchivePlan["skipped"] = [];

  for (const raw of entries) {
    const entry = raw.replace(/^\.\//, "");
    if (entry.endsWith("/")) continue; // directories come with their files
    if (!entry.startsWith(docroot)) {
      skipped.push({
        path: entry,
        reason: /(^|\/)dump\.sql$|\.sql(\.gz)?$/.test(entry) ? "database" : "outside-docroot",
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
  return { docroot, take, skipped, strip };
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
  const now = opts.now ?? Date.now();
  const usable = rows
    .filter((r) => r.restorable && r.finished_at)
    .sort((a, b) => String(b.finished_at).localeCompare(String(a.finished_at)));
  const newest = usable[0];
  if (!newest || !newest.finished_at) return null;
  const ageHours = (now - new Date(newest.finished_at).getTime()) / 3_600_000;
  return ageHours <= opts.maxAgeHours ? newest : null;
}
