// ZDQ-27: the committed Fig / Amazon Q spec and Warp workflows must match the commander programs,
// or the copies we publish describe commands the CLI does not have. Regenerate: `node completion.mjs`.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Command } from "commander";
import { programs, WARP_PICKS } from "./emit.js";
import { figCommand, figSpecSource, warpWorkflows } from "./fig.js";

const ROOT = resolve(__dirname, "../../../integrations/terminal-completions");

describe("terminal completions (ZDQ-27)", () => {
  for (const p of programs()) {
    const name = p.name();
    it(`${name}: the committed Fig spec is the generated one`, () => {
      expect(readFileSync(join(ROOT, "fig", `${name}.ts`), "utf8")).toBe(figSpecSource(p));
    });
    it(`${name}: the committed Warp workflows are the generated picks`, () => {
      const want = warpWorkflows(p).filter((w) => WARP_PICKS.has(w.file));
      const have = readdirSync(join(ROOT, "warp", name)).sort();
      expect(have).toEqual(want.map((w) => w.file).sort());
      for (const w of want)
        expect(readFileSync(join(ROOT, "warp", name, w.file), "utf8")).toBe(w.yaml);
    });
  }

  it("every Warp pick names a real leaf command", () => {
    const all = new Set(programs().flatMap((p) => warpWorkflows(p).map((w) => w.file)));
    for (const f of WARP_PICKS) expect(all.has(f), f).toBe(true);
  });

  it("maps arguments, options with values and nested commands", () => {
    const c = new Command("t");
    c.option("-p, --profile <name>", "profile").option("--dry", "dry");
    c.command("apps")
      .command("logs <app> [lines]")
      .description("logs")
      .option("--since [t]", "since");
    c.command("help");
    const spec = figCommand(c);
    expect(spec.options).toEqual([
      { name: ["-p", "--profile"], description: "profile", args: { name: "name" } },
      { name: "--dry", description: "dry" },
    ]);
    expect(spec.subcommands?.map((s) => s.name)).toEqual(["apps"]);
    const logs = spec.subcommands?.[0]?.subcommands?.[0];
    expect(logs?.args).toEqual([{ name: "app" }, { name: "lines", isOptional: true }]);
    expect(logs?.options?.[0]).toEqual({
      name: "--since",
      description: "since",
      args: { name: "t", isOptional: true },
    });
    const [wf] = warpWorkflows(c);
    expect(wf?.file).toBe("t_apps_logs.yaml");
    expect(wf?.yaml).toContain('command: "t apps logs {{app}}"');
  });
});
