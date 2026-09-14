import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { listAll, resolveSite } from "../lib/resolve.js";
import { ApiError, ZinnectorError } from "../lib/errors.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import { bytes, data, heading, log, mb, orDash, pc, spinner, table } from "../lib/ui.js";
import { statusChip } from "./sites.js";
import type {
  PhpVersionCatalogEntry,
  SiteDatabase,
  SiteQuota,
  SiteWebLogs,
  SiteWordPressCliResult,
  SitePhpVersion,
} from "../lib/types.js";

/**
 * The day-to-day hosting commands the `/developers` page promises: PHP, quota,
 * database, logs, WP-CLI and backups.
 *
 * Every one of these is a thin, honest rendering of one API operation. Where
 * the platform reports a nuance — a PHP version that is desired but not yet
 * applied, a backup set with no off-site copy, an allow-list that refused a
 * command — the nuance is shown rather than flattened, because flattening it is
 * how a CLI ends up telling a comfortable lie.
 */

export function registerHosting(program: Command): void {
  // ── php ────────────────────────────────────────────────────────────────────
  program
    .command("php")
    .argument(
      "[version]",
      "the PHP version to switch the site to, e.g. 8.4 — omit to show the current one",
    )
    .description("show or switch a site's PHP version")
    .option("-s, --site <site>", "site id or domain")
    .option("--list", "list the versions the platform offers")
    .option("--json", "machine-readable output")
    .action(
      async (
        version: string | undefined,
        opts: { site?: string; list?: boolean; json?: boolean },
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);

        if (opts.list && !opts.site) {
          // ⛔ W43-81 (D25912): the catalogue is `{data: [...]}` with `is_default`; this read
          // `results` and `default`, so `zinnector php --list` printed "PHP versions · 0" on a
          // platform offering seven. `listAll` reads the engine's envelope.
          const items = await listAll<PhpVersionCatalogEntry>(api, "/v1/catalog/php-versions");
          if (opts.json) return data(JSON.stringify(items, null, 2));
          heading("PHP versions", `${items.length}`);
          table(
            items.map((v) => [
              pc.bold(v.version),
              // Without `product_line` the engine marks a version default if it is the default on ANY
              // line (hosting/php_catalog.catalog_rows), so two rows can carry it at once.
              v.is_default ? pc.green("a line's default") : "",
              v.status === "active"
                ? pc.green("supported")
                : v.status === "hardened_legacy"
                  ? pc.yellow("past upstream support — security-patched")
                  : orDash(v.status),
            ]),
            { head: ["version", "", "status"] },
          );
          log.plain("");
          log.dim("  A site's own list can be narrower: zinnector php --site <site>");
          log.plain("");
          return;
        }

        const site = await resolveSite(api, opts.site);
        const current = await api.get<SitePhpVersion>(`/v1/sites/${site.id}/php-version`);

        if (!version) {
          if (opts.json) return data(JSON.stringify(current, null, 2));
          heading(`PHP — ${site.primary_domain || site.name}`);
          table([
            ["version", pc.bold(current.version)],
            ["can switch to", current.available.join(", ") || pc.dim("—")],
          ]);
          log.plain("");
          return;
        }

        if (!current.available.includes(version)) {
          throw new ZinnectorError({
            message: `this site cannot switch to php ${version}`,
            detail: `It offers: ${current.available.join(", ") || "nothing — the platform returned an empty list"}.`,
            remedy: "zinnector php --list",
          });
        }

        if (isInteractive()) {
          const go = await confirm(
            `switch ${site.primary_domain || site.name} from php ${current.version} to ${version}?`,
            false,
          );
          if (!go) return log.step("nothing changed");
        }

        const spin = spinner(`switching to php ${version}`);
        const after = await api.put<SitePhpVersion>(`/v1/sites/${site.id}/php-version`, {
          version,
        });
        spin.succeed(`php ${after.version}`);
        // ⛔ W43-81: `applied` exists on this PUT response only — the GET never carries it —
        // so this is the one moment the CLI can say whether the machine was told. It used to
        // say so only for `false`, and then pointed at `php --site`, which cannot show it.
        if (after.applied === true) {
          log.dim("  confirmed on the machine serving this site");
        } else if (after.applied === false) {
          log.warn("recorded, but no machine serves this site yet");
          log.dim(
            "  The version is saved as the site's desired state and provisioning applies it.",
          );
        }
        log.plain("");
      },
    );

  // ── quota ──────────────────────────────────────────────────────────────────
  program
    .command("quota")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("disk, files and database usage against what the plan grants")
    .option("--json", "machine-readable output")
    .action(async (ref: string | undefined, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      const q = await api.get<SiteQuota>(`/v1/sites/${site.id}/quota`);
      if (opts.json) return data(JSON.stringify(q, null, 2));

      heading(`Quota — ${site.primary_domain || site.name}`);
      table([
        ["disk used", mb(q.disk_used_mb)],
        ["disk limit", q.disk_limit_mb === null ? pc.dim("no cap enforced") : mb(q.disk_limit_mb)],
        [
          "disk granted",
          q.disk_allowance_gb === null
            ? pc.dim("—")
            : `${q.disk_allowance_gb} GB${q.disk_allowance_authority ? pc.dim(`  (${q.disk_allowance_authority})`) : ""}`,
        ],
        ["files used", q.inodes_used === null ? pc.dim("—") : q.inodes_used.toLocaleString()],
        [
          "file limit",
          q.inodes_limit === null ? pc.dim("no cap enforced") : q.inodes_limit.toLocaleString(),
        ],
        ["database", mb(q.db_used_mb)],
      ]);
      // A limit and an allowance are different quantities and a gap between
      // them is meaningful, so the authority is printed rather than hidden.
      log.plain("");
      log.dim("  “limit” is what is enforced today; “granted” is what the plan says.");
      log.plain("");
    });

  // ── db ─────────────────────────────────────────────────────────────────────
  program
    .command("db")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("database size, and single-use links into phpMyAdmin and the file manager")
    .option("--json", "machine-readable output")
    .action(async (ref: string | undefined, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      const db = await api.get<SiteDatabase>(`/v1/sites/${site.id}/database`);
      if (opts.json) return data(JSON.stringify(db, null, 2));

      heading(`Database — ${site.primary_domain || site.name}`);
      if (!db.available) {
        log.plain("");
        log.warn(db.reason || "no database is being served for this site yet");
        if (db.reason_code) log.dim(`  ${db.reason_code}`);
        log.plain("");
        return;
      }
      table([
        ["size", mb(db.size_mb)],
        ["tables", db.tables === null ? pc.dim("—") : String(db.tables)],
      ]);
      if (db.phpmyadmin_sso_url || db.filemanager_sso_url) {
        log.plain("");
        log.dim("  single-use links, valid for one visit:");
        if (db.phpmyadmin_sso_url)
          log.plain(`  ${pc.dim("phpMyAdmin")}    ${pc.cyan(db.phpmyadmin_sso_url)}`);
        if (db.filemanager_sso_url)
          log.plain(`  ${pc.dim("file manager")}  ${pc.cyan(db.filemanager_sso_url)}`);
      }
      log.plain("");
    });

  // ── logs ───────────────────────────────────────────────────────────────────
  program
    .command("logs")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("tail a site's access and error logs")
    .option("--access", "only the access log")
    .option("--error", "only the error log")
    .option("--build", "the build log of the most recent deploy instead")
    .option("--json", "machine-readable output")
    .action(
      async (
        ref: string | undefined,
        opts: { access?: boolean; error?: boolean; build?: boolean; json?: boolean },
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const site = await resolveSite(api, ref);

        if (opts.build) {
          const items = await api.get<{ id: string; status: string }[]>(
            `/v1/sites/${site.id}/deployments`,
          );
          const latest = Array.isArray(items) ? items[0] : undefined;
          if (!latest) {
            throw new ZinnectorError({
              message: "this site has no deploys, so there is no build log",
              remedy: "zinnector push",
            });
          }
          // ⛔⛔ W43-54 (D25033): this read `built.log ?? built.content` off an endpoint that
          // returns `{lines, complete, total}`, so every build log printed as "the provider
          // returned an empty build log" — a claim about the customer's build that was never
          // true. And a site not built by a provider (every fleet site) answers 422 there,
          // which surfaced as "the API could not accept those values". The deploy's own step
          // log is the full record for those, so that is what is shown.
          let lines: string[];
          let source: "build_provider" | "deploy_steps";
          try {
            const built = await api.get<{ lines: { message: string }[]; complete: boolean }>(
              `/v1/sites/${site.id}/deployments/${latest.id}/build-log`,
            );
            lines = built.lines.map((l) => l.message);
            source = "build_provider";
          } catch (err) {
            if (!(err instanceof ApiError) || err.status !== 422) throw err;
            const detail = await api.get<{ log: string; message: string | null }>(
              `/v1/sites/${site.id}/deployments/${latest.id}`,
            );
            lines = detail.log.split("\n").filter((l) => l.trim());
            if (detail.message) lines.push(`failed: ${detail.message}`);
            source = "deploy_steps";
          }
          if (opts.json) {
            return data(JSON.stringify({ deployment_id: latest.id, source, lines }, null, 2));
          }
          heading(`Build log — ${site.primary_domain || site.name}`, latest.id);
          if (source === "deploy_steps") {
            log.dim("  not built by a build provider — these are the deploy's own steps");
          }
          log.plain("");
          if (lines.length) data(lines.join("\n"));
          else log.dim("  the deploy has not written a line yet");
          return;
        }

        const logs = await api.get<SiteWebLogs>(`/v1/sites/${site.id}/web-logs`);
        if (opts.json) return data(JSON.stringify(logs, null, 2));

        // ⛔ `unreadable` and "empty" are different answers and the API keeps
        // them apart, so this must too: an empty string with unreadable=true is
        // "we could not look", not "your site had no traffic" (§2.44).
        if (logs.unreadable) {
          heading(`Logs — ${site.primary_domain || site.name}`);
          log.plain("");
          log.warn("the platform could not read this site's logs");
          log.dim("  This is not the same as the logs being empty.");
          log.plain("");
          process.exitCode = 1;
          return;
        }

        const wantAccess = opts.access || !opts.error;
        const wantError = opts.error || !opts.access;
        // Per stream since W43-54: on our own fleet the two logs are different files, and one
        // can be readable while the other is not. An older API omits the fields — read as true.
        const show = (
          title: string,
          text: string,
          available: boolean | undefined,
          empty: string,
        ) => {
          heading(`${title} — ${site.primary_domain || site.name}`);
          log.plain("");
          if (available === false) {
            log.warn(`the platform could not read the ${title.toLowerCase()}`);
            log.dim("  This is not the same as the log being empty.");
          } else if (text.trim()) data(text);
          else log.dim(`  ${empty}`);
        };
        if (wantError) {
          show(
            "Error log",
            logs.error,
            logs.error_available,
            "empty — nothing has been written to the error log",
          );
        }
        if (wantAccess) show("Access log", logs.access, logs.access_available, "empty");
        if (logs.truncated) {
          log.plain("");
          log.dim("  the platform returned a truncated tail, not the whole file");
        }
        log.plain("");
      },
    );

  // ── wp ─────────────────────────────────────────────────────────────────────
  program
    .command("wp")
    .argument(
      "[command...]",
      "the WP-CLI command and its arguments, e.g. plugin list — omit it with --commands",
    )
    .description("run an allow-listed WP-CLI command on a site")
    .option("-s, --site <site>", "site id or domain")
    .option("--commands", "list what the platform will run")
    .option("--json", "machine-readable output")
    .addHelpText(
      "after",
      `
The allow-list is served by the platform, never copied into this CLI, so a
command added upstream works here the same day.

  ${pc.dim("$")} zinnector wp plugin list --site example.com
  ${pc.dim("$")} zinnector wp "core version"
`,
    )
    .action(
      async (parts: string[], opts: { site?: string; commands?: boolean; json?: boolean }) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);

        if (opts.commands) {
          // ⛔ W43-81 (D25912): `wp <command...>` made the argument REQUIRED, so `wp --commands`
          // refused before reaching this branch ("missing required argument 'command'"); and the
          // list is `{data: [...]}`, which this read as `results` — 0 commands when both were fixed.
          const list = await listAll<string>(api, "/v1/wordpress/cli-commands");
          if (opts.json) return data(JSON.stringify(list, null, 2));
          heading("WP-CLI commands the platform will run", `${list.length}`);
          for (const c of list) log.plain(`  ${pc.dim("·")} wp ${c}`);
          log.plain("");
          log.dim("  Reads and idempotent cache operations only — an unrestricted");
          log.dim("  passthrough would be remote code execution as the site user.");
          log.plain("");
          return;
        }

        if (parts.length === 0) {
          throw new ZinnectorError({
            message: "no WP-CLI command given",
            detail:
              "Name the command to run, e.g. `plugin list`. `--commands` lists what the platform allows.",
            remedy: "zinnector wp --commands",
          });
        }
        const site = await resolveSite(api, opts.site);
        const command = parts.join(" ").replace(/^wp\s+/, "");
        const result = await api
          .post<SiteWordPressCliResult>(`/v1/sites/${site.id}/wordpress/cli`, { command })
          .catch((err: unknown) => {
            // The platform's refusal already lists what it allows; the next thing to type is the
            // list, not `--help`, which knows nothing about the allow-list.
            if (err instanceof ApiError && err.status === 422) {
              throw new ApiError({
                status: err.status,
                code: err.code,
                requestId: err.requestId,
                message: `the platform does not run \`wp ${command}\``,
                detail: err.detail,
                remedy: "zinnector wp --commands",
              });
            }
            throw err;
          });

        if (opts.json) return data(JSON.stringify(result, null, 2));

        if (result.stdout) data(result.stdout.replace(/\n$/, ""));
        if (result.stderr) process.stderr.write(pc.yellow(result.stderr));
        if (result.truncated) log.dim("  (output truncated by the platform)");
        // A non-zero exit is WP-CLI's answer, not our error — the spec is
        // explicit that it still answers 200. Pass it through so scripts see it.
        if (result.exit_code !== 0) process.exitCode = result.exit_code;
      },
    );

  // ── backup ─────────────────────────────────────────────────────────────────
  const backup = program.command("backup").description("list and take site backups");

  backup
    .command("list", { isDefault: true })
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("list a site's backups and what its plan grants")
    .option("--json", "machine-readable output")
    .action(async (ref: string | undefined, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      const state = await api.get<Record<string, unknown>>(`/v1/sites/${site.id}/backups`);
      if (opts.json) return data(JSON.stringify(state, null, 2));

      const backups =
        (state["backups"] as {
          id: string;
          status?: string;
          created_at?: string;
          size_bytes?: number | null;
        }[]) ?? [];
      heading(`Backups — ${site.primary_domain || site.name}`, `${backups.length}`);
      if (backups.length > 0) {
        table(
          backups.slice(0, 20).map((b) => [
            statusChip(b.status ?? ""),
            orDash(b.created_at),
            // W43-81 (D25912): the engine reports `size_bytes`; `size_mb` never existed.
            bytes(b.size_bytes ?? null),
            pc.dim(b.id),
          ]),
          { head: ["status", "taken", "size", "id"] },
        );
      } else {
        log.plain("");
        log.info("no backups yet");
      }
      log.plain("");
      table([
        ["daily backups", state["daily_backups"] ? pc.green("on") : pc.yellow("off")],
        ["retention", orDash(state["retention_days"] as number) + " days"],
        [
          "off-site copy",
          state["offsite_enabled"]
            ? pc.green("yes")
            : pc.yellow("no — every backup lives on the same host as the site"),
        ],
        [
          "on-demand left",
          state["on_demand_backups"]
            ? `${state["on_demand_remaining"] ?? "—"} of ${state["on_demand_limit"] ?? "—"}`
            : pc.dim("not included in this plan"),
        ],
      ]);
      if (state["unsupported_reason"]) {
        log.plain("");
        log.warn(String(state["unsupported_reason"]));
      }
      log.plain("");
    });

  backup
    .command("now")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("take an on-demand backup")
    .action(async (ref: string | undefined) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, ref);
      const spin = spinner("starting the backup");
      const state = await api.post<Record<string, unknown>>(`/v1/sites/${site.id}/backups`, {});
      spin.succeed("backup started");
      log.dim(`  ${state["on_demand_remaining"] ?? "—"} on-demand backups left this period`);
      log.dim(`  ${pc.cyan(`zinnector backup list ${site.id}`)} shows progress`);
      log.plain("");
    });
}
