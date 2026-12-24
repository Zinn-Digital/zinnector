import { Command } from "commander";
import { VERSION } from "./version.js";
import { pc } from "./lib/ui.js";
import { registerAuth } from "./commands/auth.js";
import { registerSites } from "./commands/sites.js";
import { registerNew } from "./commands/new.js";
import { registerDev } from "./commands/dev.js";
import { registerCheck } from "./commands/check.js";
import { registerLink } from "./commands/link.js";
import { registerPush } from "./commands/push.js";
import { registerHosting } from "./commands/hosting.js";
import { registerDomains } from "./commands/domains.js";
import { registerEstate } from "./commands/estate.js";
import { registerBulk } from "./commands/bulk.js";
import { registerAi } from "./commands/ai.js";
import { registerShare } from "./commands/share.js";
import { registerPull } from "./commands/pull.js";
import { registerSync } from "./commands/sync.js";
import { registerMcp } from "./commands/mcp.js";
import { registerApi } from "./commands/api.js";
import { registerApps } from "./commands/apps.js";

const BANNER = `
${pc.bold("Zinnector")} ${pc.dim("— the Zinn Digital developer CLI")}

Build WordPress locally with nothing installed but Node, check it against the
hosting slot you are about to deploy to, and push.

  ${pc.dim("$")} ${pc.cyan("zinnector new my-site")}      scaffold a project
  ${pc.dim("$")} ${pc.cyan("zinnector dev")}              run it locally ${pc.dim("(no Docker required)")}
  ${pc.dim("$")} ${pc.cyan("zinnector clone example.com")} pull a hosted site down to work on
  ${pc.dim("$")} ${pc.cyan("zinnector link")}             point it at a hosting slot
  ${pc.dim("$")} ${pc.cyan("zinnector check")}            pre-flight before you deploy
  ${pc.dim("$")} ${pc.cyan("zinnector push")}             deploy it

Working on a site somebody shared with you? ${pc.cyan("zinnector login")} signs you in
with your own account and shows only the sites you were given.
`;

const FOOTER = `
${pc.bold("Environment")}
  ZINNECTOR_TOKEN      an API key, instead of a stored profile
  ZINNECTOR_ISSUER     the sign-in service ${pc.dim("(default https://auth.zinndigital.com/realms/zinn)")}
  ZINNECTOR_API        API base URL ${pc.dim("(default https://api.zinndigital.com)")}
  ZINNECTOR_DEBUG=1    print stack traces
  NO_COLOR             disable colour

${pc.bold("Notes")}
  Human output goes to stderr and data to stdout, so ${pc.cyan("--json")} pipes cleanly.
  An API key is never read from the command line — only from a prompt or stdin.

  docs   ${pc.cyan("https://zinndigital.com/zinnector")}
  api    ${pc.cyan("https://zinndigital.com/developers/api")}
`;

/** `zinnector` with no command and no option: `node <script>` and nothing after it. */
export function isBareInvocation(argv: readonly string[]): boolean {
  return argv.length <= 2;
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("zinnector")
    .description("The Zinn Digital developer CLI")
    .version(VERSION, "-V, --version", "print the version")
    .option("--profile <name>", "use a named credential profile")
    .showHelpAfterError(pc.dim("(run `zinnector --help`)"))
    // The banner introduces the CLI, so only the top-level help shows it: printing it above
    // every subcommand's usage (login --help) buried the options (ZINNECTOR-AUDIT).
    .addHelpText("before", BANNER)
    .addHelpText("afterAll", FOOTER);

  // Local-first: these four need no account at all, which is the point.
  registerNew(program);
  registerDev(program);

  // Account.
  registerAuth(program);
  registerSites(program);
  registerShare(program);
  registerLink(program);
  registerPull(program);
  registerSync(program);
  registerCheck(program);
  registerPush(program);
  registerApps(program);

  // Operating a site.
  registerHosting(program);
  registerDomains(program);
  registerEstate(program);
  registerBulk(program);
  registerAi(program);
  registerMcp(program);
  registerApi(program);

  return program;
}
