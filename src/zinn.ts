// The `zinn` binary (ZDGROW-11): Zinn® Deploy apps. Same package, sign-in and error rendering as
// `zinnector`; see ./zinn/program.ts.
import { buildZinnProgram } from "./zinn/program.js";
import { renderError } from "./lib/ui.js";

buildZinnProgram()
  .parseAsync(process.argv)
  .catch((err: unknown) => {
    const code = (err as { code?: string })?.code;
    if (
      code === "commander.helpDisplayed" ||
      code === "commander.version" ||
      code === "commander.help"
    ) {
      process.exit(0);
    }
    process.exit(renderError(err));
  });
