import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildProgram } from "./program.js";
import {
  cell,
  describeProgram,
  isPublished,
  flatten,
  renderAll,
  README_END,
  README_START,
} from "../scripts/command-reference.mjs";

/**
 * The docs cannot omit a command, and cannot drift from `--help`.
 *
 * The requirement: the reference must show *"the full list of things like --help
 * does"* on every surface, generated from the CLI *"so it cannot drift from --help"*, with
 * *"a check that fails if a command exists that the docs do not list"*. This file is that
 * check. It walks the same `Command` tree `--help` prints from and compares it with every
 * committed artefact:
 *
 *   cli/command-reference.json                         → `/developers/cli` reads this
 *   cli/README.md (the marked section)                 → npm and GitHub
 *   engine/engine/kb/content/zinnector-command-reference.md   → the KB article
 *   content/site/pages.json  (`zinnector` page)        → the marketing page's command grid
 *
 * ⛔ A new command with no example is red HERE, in the CLI's own suite, before it reaches
 * any of those surfaces. The fix is one entry in `scripts/command-examples.json` and one
 * run of `node scripts/command-reference.mjs`.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..");
const MONOREPO = join(CLI, "..");
const read = (p: string) => readFileSync(p, "utf8");

process.env["NO_COLOR"] = "1";
const program = buildProgram();
const live = describeProgram(program);
const examples = JSON.parse(read(join(CLI, "scripts", "command-examples.json"))) as Record<
  string,
  unknown
>;
const rendered = renderAll(program, examples);
const every = flatten(live.commands);

describe("cell — a markdown table cell cannot be broken by its own content", () => {
  // ⛔ CodeQL caught this on its first CI run (js/incomplete-sanitization):
  // the escape character itself was not escaped. It is not a hypothetical on a
  // page that documents a CLI — a Windows path in a description is the input that breaks it,
  // and this check exists because of Windows.
  it("escapes the backslash BEFORE the pipe, so neither can eat the delimiter", () => {
    expect(cell("a|b")).toBe("a\\|b");
    expect(cell("C:\\Users\\Neil Lock\\")).toBe("C:\\\\Users\\\\Neil Lock\\\\");
    expect(cell("ends with \\")).toBe("ends with \\\\");
    expect(cell("a\\|b")).toBe("a\\\\\\|b");
  });

  it("flattens a newline rather than letting it end the row", () => {
    expect(cell("x\ny")).toBe("x y");
  });
});

describe("the public reference lists only what the published version has", () => {
  const published = JSON.parse(read(join(CLI, "published.json")));
  const names = (r: ReturnType<typeof describeProgram>) => flatten(r.commands).map((c) => c.name);

  it("a command not yet published is absent, and appears the moment the version reaches it", () => {
    // The real manifest may name nothing unpublished (right after a release), so the rule is
    // proven on a synthetic one: `api` and one command below `apps`, held back until a
    // release the registry lacks.
    const held = {
      ...published,
      unpublished: { ...published.unpublished, api: "99.0.0", "apps usage": "99.0.0" },
    };
    for (const [name, since] of Object.entries(held.unpublished) as [string, string][]) {
      expect(names(describeProgram(program, { version: "999.0.0" }))).toContain(name); // it is in the source
      expect(isPublished(name, held)).toBe(false);
      expect(names(describeProgram(program, held))).not.toContain(name);
      expect(isPublished(name, { ...held, version: since })).toBe(true);
      expect(names(describeProgram(program, { ...held, version: since }))).toContain(name);
    }
  });

  it("an option not yet published is absent, and appears the moment the version reaches it", () => {
    const flags = (version: string) =>
      flatten(
        describeProgram(program, {
          version,
          unpublishedOptions: { "apps create --store-files": "99.0.0" },
        }).commands,
      )
        .find((c) => c.name === "apps create")
        ?.options.map((o: { flags: string }) => o.flags);
    expect(flags("98.0.0")).not.toContain("--store-files");
    expect(flags("98.0.0")).toContain("--port <n>");
    expect(flags("99.0.0")).toContain("--store-files");
  });

  it("the published version is the package version", () => {
    const pkg = JSON.parse(read(join(CLI, "package.json")));
    expect(published.version).toBe(pkg.version);
  });
});

describe("the command reference is generated from the CLI itself", () => {
  it("walks a real population of commands (an empty walk passes everything)", () => {
    expect(every.length).toBeGreaterThanOrEqual(28);
    expect(every.map((c) => c.name)).toContain("dns add");
    expect(every.map((c) => c.name)).toContain("dev");
  });

  it("every command and subcommand has a runnable example", () => {
    const missing = every.filter((c) => !(c.name in examples)).map((c) => c.name);
    expect(missing).toEqual([]);
  });

  it("every argument is described, so --help and the reference explain what to type", () => {
    // ⛔ All 37 argument rows in the published reference read "| `site` | no |  |" —
    // an empty "what it is" column — and `--help` printed no Arguments section at all,
    // because every argument was declared inline in `.command("dns add <domain> <type>
    // <name> <value>")`, which carries no description. `<name>` and `<value>` on a DNS
    // record are exactly the pair a person cannot guess. The population is asserted
    // first, so a walk that finds no arguments cannot pass this by finding nothing.
    const args = every.flatMap((c) => c.arguments.map((a) => ({ command: c.name, ...a })));
    expect(args.length).toBeGreaterThanOrEqual(30);
    const undescribed = args
      .filter((a) => !a.description.trim())
      .map((a) => `${a.command} ${a.name}`);
    expect(undescribed).toEqual([]);
  });

  it("no example note repeats its own capture sentence", () => {
    // ⛔ The script that substituted hostnames into the captured 0.1.5 output
    // re-prefixed notes that already had the prefix, so 21 of them shipped as
    // "…links substituted. 1.5 against production on 2026-09-14; …links substituted." —
    // valid JSON, rendered straight onto the KB page a customer reads.
    const doubled = Object.entries(examples)
      .filter(([k]) => !k.startsWith("$"))
      .filter(([, v]) => {
        const note = (v as { note?: string }).note ?? "";
        return note.split("links substituted").length > 2;
      })
      .map(([k]) => k);
    expect(doubled).toEqual([]);
  });

  it("no example names a command that no longer exists", () => {
    // an unpublished command keeps its example in the file, ready for the re-bump
    const all = flatten(describeProgram(program, { version: "999.0.0" }).commands);
    const names = new Set(all.map((c) => c.name));
    const stale = Object.keys(examples).filter((k) => !k.startsWith("$") && !names.has(k));
    expect(stale).toEqual([]);
  });

  it("command-reference.json is what the CLI says today", () => {
    const committed = JSON.parse(read(join(CLI, "command-reference.json")));
    expect(committed).toEqual(rendered.reference);
  });

  it("the README's generated section is current and lists every command", () => {
    const readme = read(join(CLI, "README.md"));
    const start = readme.indexOf(README_START);
    const end = readme.indexOf(README_END);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = readme.slice(start, end + README_END.length);
    expect(section).toBe(rendered.readmeSection);
    for (const c of every) expect(section).toContain(`\`zinnector ${c.name}\``);
  });

  it("the KB article is current and lists every command", () => {
    const path = join(
      MONOREPO,
      "engine",
      "engine",
      "kb",
      "content",
      "zinnector-command-reference.md",
    );
    expect(existsSync(path)).toBe(true);
    const kb = read(path);
    expect(kb).toBe(rendered.kb);
    for (const c of every) expect(kb).toContain(`\`zinnector ${c.name}\``);
  });

  it("the marketing page's command grid names every top-level command", () => {
    // `/zinnector` is a CMS page; its "every command" grid is authored copy (58 locales
    // through the translation pipeline), so it cannot import the JSON. This is the check
    // that keeps it complete when a command is added.
    const pages = JSON.parse(read(join(MONOREPO, "content", "site", "pages.json")));
    const page = pages["zinnector"];
    const names = new Set<string>();
    for (const block of page.blocks) {
      for (const body of block.body ?? []) {
        if (body.kind === "featureGrid") for (const item of body.items) names.add(item.name);
      }
    }
    const missing = live.commands.map((c) => `zinnector ${c.name}`).filter((n) => !names.has(n));
    expect(missing).toEqual([]);
    // …and it names nothing the published CLI lacks (published.json): the reverse direction.
    const listed = new Set(live.commands.map((c) => `zinnector ${c.name}`));
    expect([...names].filter((n) => n.startsWith("zinnector ") && !listed.has(n))).toEqual([]);
  });
});
