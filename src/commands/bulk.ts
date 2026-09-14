import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { listAllSites } from "../lib/resolve.js";
import { ZinnectorError } from "../lib/errors.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import { data, heading, log, pc, spinner, table } from "../lib/ui.js";

/**
 * `zinnector bulk` — one platform operation across many sites.
 *
 * ⛔ This is a rate-limit control, not a convenience loop, and the CLI must not
 * quietly turn it back into one. The engine sends a single call to the hosting
 * platform for the whole selection; a client that "helpfully" iterated
 * `--site` N times would restore exactly the per-site round-trip the endpoint
 * exists to remove (CLAUDE.md §2.10 — ask what the vendor's BULK endpoint is
 * before writing a loop over its single-item one).
 */

const OPERATIONS = ["cache_purge", "malware_scan", "sitemap", "block_ip"] as const;

export function registerBulk(program: Command): void {
  program
    .command("bulk")
    .argument(
      "<operation>",
      "what to run on every selected site: cache_purge, malware_scan, sitemap or block_ip",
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

One call to the hosting platform for the whole selection, not one per site.
`,
    )
    .action(
      async (
        operation: string,
        opts: { all?: boolean; site?: string[]; status?: string; yes?: boolean; json?: boolean },
      ) => {
        if (!(OPERATIONS as readonly string[]).includes(operation)) {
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

        if (!opts.yes && isInteractive()) {
          const go = await confirm(
            `run ${operation} on ${selected.length} site${selected.length === 1 ? "" : "s"}?`,
            false,
          );
          if (!go) return log.step("nothing was run");
        }

        const spin = spinner(`running ${operation}`);
        const result = await api.post<Record<string, unknown>>("/v1/sites/bulk-vendor-operation", {
          operation,
          site_ids: selected.map((s) => s.id),
        });
        spin.succeed(`${operation} accepted for ${selected.length} sites`);

        if (opts.json) return data(JSON.stringify(result, null, 2));
        log.plain("");
        log.dim(
          "  The platform runs this asynchronously; results appear per site in the dashboard.",
        );
        log.plain("");
      },
    );
}
