import type { ZinnApi } from "../lib/api.js";
import type { Site } from "../lib/types.js";
import type {
  SiteDeploy,
  SiteHosting,
  SitePhpVersion,
  SiteQuota,
  SiteRepo,
  SiteWordPress,
} from "../lib/types.js";
import { measureTree, type LoadedProject } from "../lib/project.js";
import { detectProject } from "../lib/detect.js";
import { pickRuntime } from "../commands/dev.js";
import { isRuntimeName } from "../runtime/index.js";
import { spinner, log, pc } from "../lib/ui.js";
import {
  preflight,
  summarise,
  type LocalEnvironment,
  type PreflightSummary,
  type SlotEnvironment,
} from "./compare.js";

/**
 * Gather both halves and run the comparison.
 *
 * ⛔ The local PHP version has TWO meanings and they are not interchangeable
 * (CLAUDE.md §2.54 — name the quantity, then check it is the same noun):
 *
 *   declared  what `zinnector.json` says you develop against
 *   measured  what the runtime actually booted and reported
 *
 * They agree almost always, which is exactly why the difference is worth
 * naming: when they disagree, the declared one is a wish and the measured one
 * is the fact. `--probe` takes the measurement (≈15s); without it the declared
 * value is used and the report SAYS SO, so nobody mistakes one for the other.
 */

export interface PreflightResult {
  summary: PreflightSummary;
  local: LocalEnvironment;
  slot: SlotEnvironment;
  /** Where the local PHP figure came from. */
  localPhpSource: "measured" | "declared" | "unknown";
  site: Site;
}

export async function runPreflight(opts: {
  api: ZinnApi;
  site: Site;
  project: LoadedProject | null;
  probe: boolean;
}): Promise<PreflightResult> {
  const { api, site, project } = opts;
  const dir = project?.dir ?? process.cwd();

  const spin = spinner("reading the slot");
  const [php, hosting, quota, deploy, repo, wp] = await Promise.allSettled([
    api.get<SitePhpVersion>(`/v1/sites/${site.id}/php-version`),
    api.get<SiteHosting>(`/v1/sites/${site.id}/hosting`),
    api.get<SiteQuota>(`/v1/sites/${site.id}/quota`),
    api.get<SiteDeploy>(`/v1/sites/${site.id}/deploy`),
    api.get<SiteRepo>(`/v1/sites/${site.id}/repo`),
    api.get<SiteWordPress>(`/v1/sites/${site.id}/wordpress`),
  ]);
  spin.stop();

  const ok = <T>(r: PromiseSettledResult<T>): T | null =>
    r.status === "fulfilled" ? r.value : null;

  const phpV = ok(php);
  const quotaV = ok(quota);
  const hostingV = ok(hosting);
  const deployV = ok(deploy);
  const repoV = ok(repo);
  const wpV = ok(wp);

  const slot: SlotEnvironment = {
    php: phpV?.version ?? site.php_version ?? null,
    phpAvailable: phpV?.available ?? [],
    diskUsedMb: quotaV?.disk_used_mb ?? null,
    diskLimitMb: quotaV?.disk_limit_mb ?? null,
    inodesUsed: quotaV?.inodes_used ?? null,
    inodesLimit: quotaV?.inodes_limit ?? null,
    wordpress: wpV?.installed ? wpV.version || null : null,
    // ⛔ W43-81: `/hosting` describes a vendor PACKAGE and our own fleet has none, so it is
    // unreadable for every fleet site and this was `null` — "could not tell whether the slot has
    // finished provisioning" on a site that had been active for days. The site's own lifecycle
    // status answers the same question for every target.
    ready: hostingV ? hostingV.ready : readyFromStatus(site.status),
    deployTarget: deployV?.target ?? site.deploy_target ?? null,
    features: hostingV?.features ?? [],
    // ⛔ A 404 on /repo means "no repository connected", which is a FACT.
    // A network failure also lands here and means "could not see". They are
    // different answers, and only the first one is safe to report as `false`
    // (§2.44). `repo.status === "rejected"` cannot tell them apart on its own,
    // so we lean on the deploy record, which is a cheap database read that
    // succeeds either way and carries the repo name when there is one.
    repoConnected: repoV ? true : deployV ? Boolean(deployV.repo) : null,
  };

  const tree = measureTree(dir);
  const detected = detectProject(dir);

  let localPhp: string | null = project?.file.php ?? null;
  let localPhpSource: PreflightResult["localPhpSource"] = localPhp ? "declared" : "unknown";
  let extensions: string[] = [];
  let extensionsKnown = false;
  let localWp: string | null = detected.wordpressVersion;

  if (opts.probe) {
    const runtimeName = project?.file.runtime ?? "playground";
    if (isRuntimeName(runtimeName)) {
      const runtime = pickRuntime(runtimeName);
      const availability = await runtime.available();
      if (availability.ok || availability.installable) {
        const p = spinner(`booting the ${runtimeName} runtime to measure it`);
        try {
          const probed = await runtime.probe({
            dir,
            port: Number(project?.file.port ?? 9400) + 1,
            php: localPhp ?? "8.3",
            wordpress: project?.file.wordpress ?? "latest",
          });
          p.succeed(`measured the ${runtimeName} runtime`);
          if (probed.php) {
            localPhp = probed.php;
            localPhpSource = "measured";
          }
          extensions = probed.extensions;
          extensionsKnown = probed.extensionsKnown;
          localWp = probed.wordpress ?? localWp;
        } catch (err) {
          // A probe that fails must not be reported as a measurement, and must
          // not abort the whole pre-flight either — the slot half is still
          // worth having.
          p.fail("could not measure the local runtime");
          log.dim(`  ${(err as Error).message}`);
        }
      } else {
        log.warn(
          `--probe was asked for but the ${runtimeName} runtime is unavailable; using the declared version`,
        );
        log.dim(`  ${availability.reason ?? ""}`);
      }
    }
  }

  const local: LocalEnvironment = {
    php: localPhp,
    phpExtensions: extensions,
    phpExtensionsKnown: extensionsKnown,
    wordpress: localWp,
    bytes: tree.bytes,
    files: tree.files,
    runtime: project?.file.runtime ?? "playground",
  };

  if (tree.skipped.length > 0) {
    log.dim(`  size excludes: ${tree.skipped.join(", ")}`);
  }

  return {
    summary: summarise(preflight(local, slot)),
    local,
    slot,
    localPhpSource,
    site,
  };
}

/** One line naming where the local PHP figure came from. Never omitted. */
export function localPhpNote(source: PreflightResult["localPhpSource"]): string {
  switch (source) {
    case "measured":
      return pc.dim("local php was MEASURED by booting the runtime");
    case "declared":
      return pc.dim(
        "local php is the version DECLARED in zinnector.json — run with --probe to measure it",
      );
    default:
      return pc.dim(
        "no local php version is known — run `zinnector dev --once` or set it in zinnector.json",
      );
  }
}

/** Whether a site's lifecycle status means provisioning has finished — `null` when it does not say. */
export function readyFromStatus(status: string | undefined): boolean | null {
  const s = (status ?? "").toLowerCase();
  if (s === "active" || s === "suspended") return true;
  if (s === "pending" || s === "provisioning") return false;
  return null;
}
