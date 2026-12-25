import { build, context } from "esbuild";
import { chmod } from "node:fs/promises";
import { join } from "node:path";

// The published artefact must be self-contained: a consumer runs
// `npm i -g zinnector` and gets one bundled file plus `commander` and
// `picocolors`. Nothing from the pnpm workspace may leak into it — those are
// private packages that do not exist on the public registry, so a stray runtime
// import would install fine and crash on a stranger's machine.
//
// ⛔ The WordPress Playground runtime is deliberately neither bundled nor a
// dependency: `@php-wasm` alone is 456 MB because it ships every PHP build from
// 5.2 to 8.5, and the whole install measured 574 MB. It is fetched on demand
// into the CLI's own cache the first time `zinnector dev` needs it — see
// src/runtime/playground.ts.
//
// esbuild rather than a higher-level bundler on purpose: it has no dependency
// tree of its own, which keeps this package out of the way of the workspace's
// supply-chain policy (pnpm-workspace.yaml, CLAUDE.md §2.2).
// `--outdir=<dir>` builds elsewhere, so the packed-file test never touches dist/.
const outdir = process.argv.find((a) => a.startsWith("--outdir="))?.slice(9) ?? "dist";
const options = {
  // Two binaries, one package: `zinnector` (WordPress) and `zinn` (Zinn Deploy apps, ZDGROW-11).
  entryPoints: { index: "src/index.ts", zinn: "src/zinn.ts" },
  outdir,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: false,
  // Whitespace only: names and syntax stay readable. esbuild keeps a comment that sits inside an
  // expression, and ours cite internal records; this is the option that drops every comment.
  minifyWhitespace: true,
  external: ["commander", "picocolors"],
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const ctx = await context(options);
  await ctx.watch();
  console.log("watching…");
} else {
  await build(options);
  await chmod(join(outdir, "index.js"), 0o755);
  await chmod(join(outdir, "zinn.js"), 0o755);
}
