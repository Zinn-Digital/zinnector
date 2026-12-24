import { buildProgram, isBareInvocation } from "./program.js";
import { renderError, log, pc } from "./lib/ui.js";

/**
 * Entry point.
 *
 * Everything that can fail is funnelled through `renderError`, so a user never
 * sees a raw stack trace and every failure carries a remedy. The exit code is
 * meaningful: 0 success, 1 a finding or a refusal, 70 an internal error, 77 an
 * authentication or permission problem.
 */

const MINIMUM_NODE = 24;

function checkNode(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (Number.isFinite(major) && major < MINIMUM_NODE) {
    log.fail(
      `Zinnector needs Node ${MINIMUM_NODE} or newer — this is Node ${process.versions.node}`,
    );
    log.plain("");
    log.plain(`  ${pc.dim("try")}  ${pc.cyan("https://nodejs.org/en/download")}`);
    log.plain("");
    process.exit(78);
  }
}

async function main(): Promise<void> {
  checkNode();
  const program = buildProgram();
  // Bare `zinnector` prints the help on stdout and exits 0. Commander's default is help on
  // stderr + exit 1, which failed the winget validation run (it launches the bare command).
  if (isBareInvocation(process.argv)) {
    program.outputHelp();
    return;
  }
  await program.parseAsync(process.argv);
}

main().catch((err: unknown) => {
  // Commander throws for --help and --version; those are not failures.
  const code = (err as { code?: string })?.code;
  if (code === "commander.helpDisplayed" || code === "commander.version") process.exit(0);
  if (code === "commander.help") process.exit(0);
  process.exit(renderError(err));
});

// A broken pipe is what happens when someone runs `zinnector sites | head`.
// It is not an error and must not print one.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
});
