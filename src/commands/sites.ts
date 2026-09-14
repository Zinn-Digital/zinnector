import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { listAllSites, resolveSite } from "../lib/resolve.js";
import { data, heading, log, mb, orDash, pc, table } from "../lib/ui.js";
import type {
  SiteDatabase,
  SiteDeploy,
  SiteHosting,
  SitePhpVersion,
  SiteQuota,
  SiteWordPress,
} from "../lib/types.js";

/** Colour a status word without ever making colour the only signal. */
export function statusChip(status: string): string {
  const s = status.toLowerCase();
  if (["active", "live", "running", "ready", "succeeded", "success"].includes(s))
    return pc.green(status);
  if (["suspended", "failed", "error", "deleted"].includes(s)) return pc.red(status);
  if (["provisioning", "pending", "building", "deploying", "queued", "in_progress"].includes(s))
    return pc.yellow(status);
  return status;
}

export function registerSites(program: Command): void {
  program
    .command("sites")
    .description("list the sites this key can see")
    .option("--json", "machine-readable output")
    .option("--status <status>", "only sites in this status")
    .action(async (opts: { json?: boolean; status?: string }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      let sites = await listAllSites(api);
      if (opts.status) {
        sites = sites.filter((s) => s.status?.toLowerCase() === opts.status?.toLowerCase());
      }

      if (opts.json) {
        data(JSON.stringify(sites, null, 2));
        return;
      }

      if (sites.length === 0) {
        heading("Sites", "0");
        log.plain("");
        // §2.44 — an empty list is ambiguous, so say what it can mean rather
        // than presenting it as a clean result.
        log.warn("no sites came back");
        log.dim("  That may mean this organisation has none, or that the key lacks `sites.view`.");
        log.dim("  `zinnector whoami --scopes` shows what the key carries.");
        log.plain("");
        return;
      }

      heading("Sites", `${sites.length}`);
      table(
        sites.map((s) => [
          pc.bold(s.primary_domain || s.name),
          statusChip(s.status ?? ""),
          `php ${orDash(s.php_version)}`,
          orDash(s.deploy_target),
          pc.dim(s.id),
        ]),
        { head: ["domain", "status", "php", "target", "id"] },
      );
      log.plain("");
      api.warnIfThrottled();
    });

  program
    .command("status")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("everything the platform knows about one site")
    .option("--json", "machine-readable output")
    .action(async (ref: string | undefined, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);

      // Read every facet at once. `settled` rather than `all` on purpose: a
      // site on our own fleet returns 404 for `hosting`, which is a fact about
      // the site, not a failure of the command (CLAUDE.md §2.44 — distinguish
      // "nothing to show" from "could not see").
      const [php, hosting, quota, db, deploy, wp] = await Promise.allSettled([
        api.get<SitePhpVersion>(`/v1/sites/${site.id}/php-version`),
        api.get<SiteHosting>(`/v1/sites/${site.id}/hosting`),
        api.get<SiteQuota>(`/v1/sites/${site.id}/quota`),
        api.get<SiteDatabase>(`/v1/sites/${site.id}/database`),
        api.get<SiteDeploy>(`/v1/sites/${site.id}/deploy`),
        api.get<SiteWordPress>(`/v1/sites/${site.id}/wordpress`),
      ]);

      const val = <T>(r: PromiseSettledResult<T>): T | null =>
        r.status === "fulfilled" ? r.value : null;

      if (opts.json) {
        data(
          JSON.stringify(
            {
              site,
              php: val(php),
              hosting: val(hosting),
              quota: val(quota),
              database: val(db),
              deploy: val(deploy),
              wordpress: val(wp),
            },
            null,
            2,
          ),
        );
        return;
      }

      heading(site.primary_domain || site.name, site.id);
      table([
        ["status", statusChip(site.status ?? "")],
        ["product line", orDash(site.product_line)],
        ["stack", orDash(site.stack_type)],
        ["region", orDash(site.region)],
        ["deploy target", orDash(site.deploy_target)],
        ["plan", orDash(site.plan_name)],
      ]);

      const phpV = val(php);
      if (phpV) {
        log.plain("");
        log.info(pc.bold("PHP"));
        table([
          ["version", pc.bold(phpV.version)],
          ["can switch to", phpV.available.join(", ") || pc.dim("—")],
        ]);
      }

      const q = val(quota);
      if (q) {
        log.plain("");
        log.info(pc.bold("Quota"));
        table([
          [
            "disk",
            `${mb(q.disk_used_mb)} used${q.disk_limit_mb === null ? pc.dim("  (no cap enforced)") : ` of ${mb(q.disk_limit_mb)}`}`,
          ],
          [
            "files",
            q.inodes_limit === null
              ? `${(q.inodes_used ?? 0).toLocaleString()}${pc.dim("  (no cap enforced)")}`
              : `${(q.inodes_used ?? 0).toLocaleString()} of ${q.inodes_limit.toLocaleString()}`,
          ],
          ["database", mb(q.db_used_mb)],
        ]);
      }

      const d = val(deploy);
      if (d) {
        log.plain("");
        log.info(pc.bold("Deploy"));
        table([
          ["status", statusChip(d.status ?? "")],
          ["target", orDash(d.target)],
          ["repository", orDash(d.repo)],
          ["commit", orDash(d.commit?.slice(0, 12))],
          ["live url", orDash(d.live_url)],
          ["last deployed", orDash(d.last_deployed_at)],
        ]);
        if (d.message) {
          log.plain("");
          log.warn(d.message);
        }
      }

      const w = val(wp);
      if (w?.installed) {
        log.plain("");
        log.info(pc.bold("WordPress"));
        table([
          ["version", orDash(w.version)],
          [
            "up to date",
            w.is_latest === null
              ? pc.dim("the platform did not say")
              : w.is_latest
                ? pc.green("yes")
                : pc.yellow(`no — ${w.update_version} available`),
          ],
          ["multisite", w.is_multisite ? "yes" : "no"],
        ]);
      }

      const dbv = val(db);
      if (dbv && !dbv.available && dbv.reason) {
        log.plain("");
        log.warn(`database: ${dbv.reason}`);
      }

      // Name what could NOT be read, rather than leaving a silent gap.
      const unread: string[] = [];
      // A fleet site has no vendor hosting package by design (spec: it answers 404), so naming
      // it as "not readable" reported a normal state as a gap on every site on our own fleet.
      if (!val(hosting) && site.deploy_target !== "fleet") unread.push("hosting package");
      if (!phpV) unread.push("php");
      if (!q) unread.push("quota");
      if (!d) unread.push("deploy");
      if (unread.length > 0) {
        log.plain("");
        log.dim(`  not readable for this site: ${unread.join(", ")}`);
      }
      log.plain("");
    });
}
