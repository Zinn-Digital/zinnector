import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { listAllSites } from "../lib/resolve.js";
import { ZinnectorError } from "../lib/errors.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import { data, heading, log, pc, spinner, table } from "../lib/ui.js";

/**
 * `zinnector bulk` — one operation across many sites, as a durable bulk job.
 *
 * P3-149: this used to call `POST /v1/sites/bulk-vendor-operation`, which ran inside the
 * request with no preview, no confirmation and no job record (now deprecated). It runs
 * `POST /v1/bulk-jobs/preview` then `POST /v1/bulk-jobs`: the engine answers per site what
 * would happen, demands the typed phrase where the operation needs one, and keeps a report
 * (`zinnector bulk` never loops over sites itself — the engine owns the fan-out).
 */

/** The CLI's old verbs, and the job operation each one now is. `sitemap` has no successor:
 * WordPress builds its sitemap on every request on our fleet, so it could never succeed. */
export const JOB_OPERATION: Record<string, string> = {
  cache_purge: "cdn_purge",
  malware_scan: "malware_scan",
  block_ip: "clear_ip_blocks",
};
const OPERATIONS = Object.keys(JOB_OPERATION);

export function registerBulk(program: Command): void {
  program
    .command("bulk")
    .argument(
      "<operation>",
      "what to run on every selected site: cache_purge, malware_scan or block_ip",
    )
    .description(`run one operation across many sites (${OPERATIONS.join(", ")})`)
    .option("--all", "every site this key can see")
    .option("--site <site...>", "specific sites, by id or domain")
    .option("--status <status>", "every site in this status")
    .option("-y, --yes", "do not ask")
    .option("--json", "machine-readable output")
    .addHelpText(
      "after",
      `
  ${pc.dim("$")} zinnector bulk cache_purge --all
  ${pc.dim("$")} zinnector bulk malware_scan --status active

Runs as a durable bulk job: you see a per-site preview first, and the report stays in the dashboard.
`,
    )
    .action(
      async (
        operation: string,
        opts: { all?: boolean; site?: string[]; status?: string; yes?: boolean; json?: boolean },
      ) => {
        if (!OPERATIONS.includes(operation)) {
          throw new ZinnectorError({
            message: `unknown bulk operation “${operation}”`,
            detail: `The platform runs: ${OPERATIONS.join(", ")}.`,
            remedy: `zinnector bulk cache_purge --all`,
          });
        }

        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const all = await listAllSites(api);

        let selected = all;
        if (opts.site && opts.site.length > 0) {
          const wanted = new Set(opts.site.map((s) => s.toLowerCase()));
          selected = all.filter(
            (s) =>
              wanted.has(s.id.toLowerCase()) ||
              wanted.has((s.primary_domain ?? "").toLowerCase()) ||
              wanted.has((s.name ?? "").toLowerCase()),
          );
          const found = new Set(
            selected.flatMap((s) => [s.id.toLowerCase(), (s.primary_domain ?? "").toLowerCase()]),
          );
          const missing = [...wanted].filter((w) => !found.has(w));
          if (missing.length > 0) {
            throw new ZinnectorError({
              message: `no site matching: ${missing.join(", ")}`,
              detail: "Nothing was run. Fix the selection and try again.",
              remedy: "zinnector sites",
            });
          }
        } else if (opts.status) {
          selected = all.filter((s) => s.status?.toLowerCase() === opts.status?.toLowerCase());
        } else if (!opts.all) {
          throw new ZinnectorError({
            message: "no sites selected",
            detail:
              "Choose --all, --status <status>, or --site <site...>. A bulk operation with no selection is refused rather than guessed at.",
            remedy: "zinnector bulk cache_purge --all",
          });
        }

        if (selected.length === 0) {
          // §2.44 — an empty selection is not a successful no-op. Say so, and
          // exit non-zero so a pipeline does not read this as "done".
          log.plain("");
          log.warn("that selection matched no sites — nothing was run");
          log.plain("");
          process.exitCode = 1;
          return;
        }

        heading(`Bulk ${operation}`, `${selected.length} sites`);
        log.plain("");
        table(selected.slice(0, 15).map((s) => [pc.dim("·"), s.primary_domain || s.name]));
        if (selected.length > 15) log.dim(`  …and ${selected.length - 15} more`);
        log.plain("");

        const jobOperation = JOB_OPERATION[operation] as string;
        const request = {
          operation: jobOperation,
          selector: "sites",
          site_ids: selected.map((s) => s.id),
        };
        const preview = await api.post<{
          eligible: number;
          confirmation_required: boolean;
          confirmation_phrase: string | null;
        }>("/v1/bulk-jobs/preview", request);
        log.step(`${preview.eligible} of ${selected.length} sites can take ${operation}`);
        if (preview.eligible === 0) {
          log.warn("no selected site can take this operation — nothing was run");
          process.exitCode = 1;
          return;
        }

        if (!opts.yes && isInteractive()) {
          const go = await confirm(
            `run ${operation} on ${preview.eligible} site${preview.eligible === 1 ? "" : "s"}?`,
            false,
          );
          if (!go) return log.step("nothing was run");
        } else if (!opts.yes) {
          throw new ZinnectorError({
            message: "needs confirmation",
            detail: "This is not an interactive terminal. Nothing was run.",
            remedy: `zinnector bulk ${operation} --all --yes`,
          });
        }

        const spin = spinner(`starting ${operation}`);
        const job = await api.post<Record<string, unknown>>(
          "/v1/bulk-jobs",
          preview.confirmation_required
            ? { ...request, confirm: preview.confirmation_phrase }
            : request,
          { idempotent: true },
        );
        spin.succeed(`${operation} started on ${preview.eligible} sites`);

        if (opts.json) return data(JSON.stringify(job, null, 2));
        log.plain("");
        log.dim("  This is a bulk job: the per-site report is on the Bulk jobs page.");
        log.plain("");
      },
    );
}
