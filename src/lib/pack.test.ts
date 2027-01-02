import { describe, it, expect } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  chmodSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { ignoreMatcher, isSecretFile, packTarGz, planPack, ustarSplit } from "./pack.js";

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "zinn-pack-"));
  writeFileSync(join(dir, "package.json"), '{"name":"x"}');
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "index.js"), "console.log(1)\n");
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(dir, "run.sh"), 0o755);
  writeFileSync(join(dir, ".env"), "KEY=secret\n");
  writeFileSync(join(dir, ".env.example"), "KEY=\n");
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "i.js"), "x");
  mkdirSync(join(dir, "logs"));
  writeFileSync(join(dir, "logs", "a.log"), "x");
  writeFileSync(join(dir, ".zinnignore"), "# comment\nlogs/\n*.tmp\n");
  writeFileSync(join(dir, "scratch.tmp"), "x");
  symlinkSync("/etc/passwd", join(dir, "outside"));
  const deep = join(dir, ...Array.from({ length: 12 }, (_, i) => `folder-number-${i}-abcdefghij`));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "deep-file.txt"), "deep\n");
  return dir;
}

function unpack(archive: Buffer): string {
  const out = mkdtempSync(join(tmpdir(), "zinn-unpack-"));
  const file = join(out, "..", `${out.split("/").pop()}.tgz`);
  writeFileSync(file, archive);
  execFileSync("tar", ["-xzf", file, "-C", out]);
  return out;
}

describe("pack (zinnector apps deploy ., owner idea 1)", () => {
  it("packs the source and leaves out secrets, dependencies, ignored files and links", async () => {
    const dir = folder();
    const plan = await planPack(dir);
    const paths = plan.files.map((f) => f.path);
    expect(paths).toContain("package.json");
    expect(paths).toContain("src/index.js");
    expect(paths).toContain(".env.example");
    expect(paths).not.toContain(".env");
    expect(paths.some((p) => p.startsWith("node_modules/"))).toBe(false);
    expect(paths.some((p) => p.startsWith("logs/"))).toBe(false);
    expect(paths).not.toContain("scratch.tmp");
    expect(paths).not.toContain("outside");
    expect(plan.skipped.secrets).toEqual([".env"]);
    expect(plan.skipped.links).toBe(1);
    const out = unpack(packTarGz(dir, plan));
    expect(readFileSync(join(out, "src", "index.js"), "utf8")).toBe("console.log(1)\n");
    expect(statSync(join(out, "run.sh")).mode & 0o111).toBeTruthy();
    expect(statSync(join(out, "package.json")).mode & 0o111).toBe(0);
    // A path longer than ustar's 100 + 155 bytes still arrives whole (PAX record).
    const deep = paths.find((p) => p.endsWith("deep-file.txt")) ?? "";
    expect(Buffer.byteLength(deep)).toBeGreaterThan(255);
    expect(readFileSync(join(out, deep), "utf8")).toBe("deep\n");
  });

  it("in a git working copy packs what git would commit, so .gitignore is honoured", async () => {
    const dir = folder();
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "bundle.js"), "x");
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const plan = await planPack(dir);
    const paths = plan.files.map((f) => f.path);
    expect(plan.viaGit).toBe(true);
    expect(paths).toContain("src/index.js");
    expect(paths).not.toContain("dist/bundle.js");
    expect(paths).not.toContain(".env");
    // Three git starts: on a full box one took 4.7 s (2 Jan 2027), so the default 5 s measures the box.
  }, 60_000);

  it("knows which env files are secrets", () => {
    expect(isSecretFile(".env")).toBe(true);
    expect(isSecretFile("api/.env.production")).toBe(true);
    expect(isSecretFile(".env.local")).toBe(true);
    expect(isSecretFile(".env.example")).toBe(false);
    expect(isSecretFile("env.ts")).toBe(false);
  });

  it("matches .zinnignore patterns by name, folder and anchor", () => {
    const m = ignoreMatcher(["logs/", "*.tmp", "/top.txt", "# x"]);
    expect(m("logs/a.log")).toBe(true);
    expect(m("app/logs/a.log")).toBe(true);
    expect(m("logs.txt")).toBe(false);
    expect(m("a/b.tmp")).toBe(true);
    expect(m("top.txt")).toBe(true);
    expect(m("sub/top.txt")).toBe(false);
  });

  it("splits a long path into ustar name + prefix, or says it cannot", () => {
    expect(ustarSplit("a/b")).toEqual({ name: "a/b", prefix: "" });
    const p = `${"d".repeat(90)}/${"f".repeat(60)}`;
    expect(ustarSplit(p)).toEqual({ name: "f".repeat(60), prefix: "d".repeat(90) });
    expect(ustarSplit("x".repeat(300))).toBeNull();
  });
});
