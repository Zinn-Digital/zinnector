// ZDQ-27 (register P4-39): the Fig / Amazon Q CLI autocomplete spec and the Warp workflows for the
// `zinn` and `zinnector` binaries are GENERATED from the commander programs, so the published copies
// in withfig/autocomplete and warpdotdev/workflows can never describe a command the CLI does not have.
// `node completion.mjs` writes them to integrations/terminal-completions/; fig.test.ts fails when the
// committed copy drifts from the program.
import type { Argument, Command, Option } from "commander";

interface FigArg {
  name: string;
  isOptional?: boolean;
  isVariadic?: boolean;
}
interface FigOption {
  name: string | string[];
  description: string;
  args?: FigArg;
}
export interface FigSubcommand {
  name: string;
  description: string;
  args?: FigArg | FigArg[];
  options?: FigOption[];
  subcommands?: FigSubcommand[];
}

function visible(c: Command): boolean {
  return c.name() !== "help" && !(c as unknown as { _hidden?: boolean })._hidden;
}

function arg(a: Argument): FigArg {
  const out: FigArg = { name: a.name() };
  if (!a.required) out.isOptional = true;
  if (a.variadic) out.isVariadic = true;
  return out;
}

function option(o: Option): FigOption {
  const names = [o.short, o.long].filter((n): n is string => Boolean(n));
  const out: FigOption = {
    name: names.length === 1 ? (names[0] as string) : names,
    description: o.description,
  };
  const m = /[<[]([^>\]]+)[>\]]/.exec(o.flags);
  if (m) {
    out.args = { name: (m[1] as string).replace(/\.\.\.$/, "") };
    if (o.optional) out.args.isOptional = true;
  }
  return out;
}

export function figCommand(cmd: Command): FigSubcommand {
  const out: FigSubcommand = { name: cmd.name(), description: cmd.description() };
  const args = cmd.registeredArguments.map(arg);
  if (args.length === 1) out.args = args[0];
  else if (args.length > 1) out.args = args;
  const opts = cmd.options.filter((o) => !o.hidden).map(option);
  if (opts.length) out.options = opts;
  const subs = cmd.commands.filter(visible).map(figCommand);
  if (subs.length) out.subcommands = subs;
  return out;
}

/** The spec file withfig/autocomplete takes at src/<name>.ts. */
export function figSpecSource(cmd: Command): string {
  const spec = figCommand(cmd);
  return (
    `// Generated from the ${spec.name} CLI (https://www.npmjs.com/package/zinnector) by Zinn Digital.\n` +
    `const completionSpec: Fig.Spec = ${JSON.stringify(spec, null, 2)};\n\nexport default completionSpec;\n`
  );
}

const q = (s: string): string => JSON.stringify(s);

/** Leaf commands as Warp workflows (warpdotdev/workflows specs/<tool>/<file>.yaml). */
export function warpWorkflows(cmd: Command): { file: string; yaml: string }[] {
  const out: { file: string; yaml: string }[] = [];
  const walk = (c: Command, path: string[]): void => {
    const subs = c.commands.filter(visible);
    const here = [...path, c.name()];
    if (subs.length === 0 && path.length > 0) {
      const req = c.registeredArguments.filter((a) => a.required);
      const command = [...here, ...req.map((a) => `{{${a.name()}}}`)].join(" ");
      const lines = [
        "---",
        `name: ${q(`${here.join(" ")}: ${c.description()}`)}`,
        `command: ${q(command)}`,
        "tags:",
        `  - ${here[0] as string}`,
        `description: ${q(c.description())}`,
      ];
      if (req.length === 0) lines.push("arguments: []");
      else {
        lines.push("arguments:");
        for (const a of req) {
          lines.push(`  - name: ${a.name()}`, `    description: ${q(a.description || a.name())}`);
          lines.push("    default_value: ~");
        }
      }
      lines.push(
        `source_url: ${q("https://www.npmjs.com/package/zinnector")}`,
        "author: Zinn Digital",
        `author_url: ${q("https://zinndigital.com")}`,
        "shells: []",
      );
      out.push({
        file: `${here.join("_").replace(/-/g, "_")}.yaml`,
        yaml: lines.join("\n") + "\n",
      });
    }
    for (const s of subs) walk(s, here);
  };
  walk(cmd, []);
  return out;
}
