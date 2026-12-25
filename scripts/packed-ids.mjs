#!/usr/bin/env node
// Refuses a packed CLI whose text carries our internal references (0.1.11 published 183 tracker ids).
//
//   node scripts/packed-ids.mjs <tarball.tgz>    exit 1 and list them; exit 0 only when every file was read
//
// The generator strips operation summaries (scripts/cli-genoperations.py). This reads the file a
// stranger downloads, so a reference in any other string, a kept code comment, the README or
// package.json is caught too. cli-release.yml runs it on the tarball before anything is published.
import { execFileSync } from "node:child_process";

const INTERNAL = new RegExp(
  [
    // Tracker and wave ids: P3-070, za-211, ANS-126, W43-81, W40-DEVTOOL, ZDGROW-11.
    String.raw`(?<![\w/.-])(?:P[0-9]{1,2}[A-Za-z]?|PF|za|zs|ANS|GAP|DAY|ZDGROW|ZDUX|ZDQ|ZINN)-[0-9]{1,4}[a-z]?(?![\w-])`,
    String.raw`(?<![\w/.-])W[0-9]{2}(?:-[0-9A-Z]{1,10}|[A-Z]{2,8})\b`,
    String.raw`(?<![\w/.-])D[0-9]{4,6}(?!\w)`,
    // Our documents, rule numbers and this machine's paths.
    String.raw`(?<!\w)docs/[0-9]{2,4}(?![0-9])`,
    String.raw`CLAUDE\.md`,
    String.raw`(?:§|\\xA7) ?[0-9]`,
    String.raw`/home/zinn\b`,
    // The markers our source comments use: one of these means a comment was kept.
    "[⛔⭐⚖]",
  ].join("|"),
  "gu",
);

const tarball = process.argv[2];
const tar = (...args) =>
  execFileSync("tar", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const files = tar("-tzf", tarball)
  .split("\n")
  .filter((f) => f && !f.endsWith("/"));
for (const need of ["package/dist/index.js", "package/dist/zinn.js", "package/README.md"]) {
  if (files.includes(need)) continue;
  console.error(`${tarball} has no ${need}: nothing was proved`);
  process.exit(2);
}
const hits = files.flatMap((file) => {
  const text = tar("-xzOf", tarball, file);
  return [...text.matchAll(INTERNAL)].map(
    (m) =>
      `${file}: ${m[0]}  … ${text.slice(Math.max(0, m.index - 60), m.index + 40).replace(/\s+/g, " ")} …`,
  );
});
for (const hit of hits.slice(0, 20)) console.error(hit);
console.log(`${hits.length} internal references in ${files.length} packed files`);
process.exit(hits.length ? 1 : 0);
