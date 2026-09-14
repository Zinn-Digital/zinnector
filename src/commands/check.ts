import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { resolveSite } from "../lib/resolve.js";
import { findProject } from "../lib/project.js";
import { runPreflight, localPhpNote, type PreflightResult } from "../preflight/run.js";
import type { Finding, Severity } from "../preflight/compare.js";
import { data, heading, log, pc, sym, wrap } from "../lib/ui.js";

/**
 * `zinnector check` — the pre-flight.
 *
 * ⚖️ Asked for by name by the owner: warn a developer that they built on one
 * PHP version and are about to deploy to another, and let them push anyway.
 *
 * The exit code is the contract for CI:
 *   0  nothing to report (things that could not be checked are still listed)
 *   1  at least one finding
 * `--strict` additionally fails on `unknown`, for a pipeline that would rather
 * stop than deploy on an unverified comparison.
 */

const MARK: Record<Severity, string> = {
  high: pc.red(sym.fail),
  medium: pc.yellow(sym.warn),
  low: pc.yellow(sym.info),
  unknown: pc.dim("?"),
  pass: pc.green(sym.ok),
};

/**
 * The word beside the mark, and its colour, kept apart.
 *
 * ⛔ Padding a string that already carries ANSI escapes pads the escapes too, so
 * the column is right with `NO_COLOR` and visibly ragged without it. Pad the
 * plain word, then colour the padded result.
 */
const LABEL: Record<Severity, string> = {
  high: "high",
  medium: "warn",
  low: "note",
  unknown: "unknown",
  pass: "ok",
};

const PAINT: Record<Severity, (s: string) => string> = {
  high: pc.red,
  medium: pc.yellow,
  low: pc.yellow,
  unknown: pc.dim,
  pass: pc.green,
};

export function renderFindings(findings: Finding[], opts: { all: boolean }): void {
  const shown = opts.all ? findings : findings.filter((f) => f.severity !== "pass");
  for (const f of shown) {
    const label = PAINT[f.severity](LABEL[f.severity].padEnd(8));
    log.plain(`  ${MARK[f.severity]} ${label}  ${f.title}`);
    if (f.detail) {
      for (const line of wrap(f.detail, 66)) log.plain(`      ${pc.dim(line)}`);
    }
    if (f.remedy && f.severity !== "pass") {
      log.plain(`      ${pc.dim("try")} ${pc.cyan(f.remedy)}`);
    }
    if (f.detail || f.remedy) log.plain("");
  }
}

export function renderSummary(result: PreflightResult, opts: { all: boolean }): void {
  const { summary } = result;
  heading(`Pre-flight — ${result.site.primary_domain || result.site.name}`, result.site.id);
  log.plain("");
  log.plain(
    `  ${pc.dim("local")}   php ${pc.bold(result.local.php ?? "—")}   ` +
      `${result.local.files.toLocaleString()} files, ${(result.local.bytes / 1048576).toFixed(1)} MB`,
  );
  log.plain(
    `  ${pc.dim("slot")}    php ${pc.bold(result.slot.php ?? "—")}   ` +
      `target ${result.slot.deployTarget ?? "—"}`,
  );
  log.plain(`  ${localPhpNote(result.localPhpSource)}`);
  log.plain("");

  renderFindings(summary.findings, opts);

  const parts = [
    `${summary.passed} passed`,
    summary.problems.length > 0 ? pc.yellow(`${summary.problems.length} to look at`) : null,
    // §2.44 — the count of things that could NOT be checked is always shown,
    // because a report that hides it reads as a clean bill of health.
    summary.unknown > 0 ? pc.dim(`${summary.unknown} could not be checked`) : null,
  ].filter(Boolean);
  log.plain(`  ${parts.join(pc.dim("  ·  "))}`);
  log.plain("");
}

export function registerCheck(program: Command): void {
  program
    .command("check")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("compare this project against the slot you are about to deploy to")
    .option(
      "--probe",
      "boot the local runtime and MEASURE its php, rather than trusting zinnector.json",
    )
    .option("--all", "show passing checks too")
    .option("--strict", "also fail when something could not be checked")
    .option("--json", "machine-readable output")
    .action(
      async (
        ref: string | undefined,
        opts: { probe?: boolean; all?: boolean; strict?: boolean; json?: boolean },
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const project = findProject();
        const site = await resolveSite(api, ref);
        const result = await runPreflight({
          api,
          site,
          project,
          probe: Boolean(opts.probe),
        });

        if (opts.json) {
          data(
            JSON.stringify(
              {
                site: { id: site.id, domain: site.primary_domain },
                local: result.local,
                slot: result.slot,
                local_php_source: result.localPhpSource,
                findings: result.summary.findings,
                passed: result.summary.passed,
                unknown: result.summary.unknown,
                problems: result.summary.problems.length,
                worst: result.summary.worst,
              },
              null,
              2,
            ),
          );
        } else {
          renderSummary(result, { all: Boolean(opts.all) });
          if (result.summary.problems.length > 0) {
            log.dim(
              `  none of this blocks a deploy — ${pc.cyan("zinnector push --force")} proceeds anyway`,
            );
            log.plain("");
          }
        }

        const failed =
          result.summary.problems.length > 0 ||
          (opts.strict === true && result.summary.unknown > 0);
        if (failed) process.exitCode = 1;
      },
    );
}
