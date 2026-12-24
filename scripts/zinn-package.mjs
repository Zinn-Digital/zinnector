#!/usr/bin/env node
// Builds the thin `@zinn-digital/zinn` npm package (ZDGROW-02) and prints the path of its tarball.
//
//   node scripts/zinn-package.mjs <out-dir>            write the package and `npm pack` it
//   node scripts/zinn-package.mjs <out-dir> --no-pack  write it only, print the directory (tests:
//                                                      `npm pack` took 43 s on a loaded release box)
//
// `npx @zinn-digital/zinn deploy` needs a package of its own; the real CLI is the `zinn` binary inside
// `zinnector`. This package is one file that runs it, pinned to the SAME version as cli/package.json
// (exact, never a range), so `@zinn-digital/zinn@X` always runs `zinnector@X`.
// ⛔ npm refuses the bare name `zinn` (E403 'too similar to existing packages ini, ink, ping, pino, sinon', 2026-12-24 14:22Z), so the launcher is the scoped `@zinn-digital/zinn`. Published by cli-release.yml after
// zinnector. Nothing here is hand-edited on the registry: change it here and release.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(cli, "zinn-package"));
const parent = JSON.parse(readFileSync(join(cli, "package.json"), "utf8"));
const version = parent.version;

export function zinnPackageJson(v) {
  return {
    name: "@zinn-digital/zinn",
    version: v,
    description:
      "Zinn Deploy: ship the app your AI coder wrote. `npx @zinn-digital/zinn deploy` builds your pushed repo and gives you a live URL, no account needed for a 24-hour trial. A thin launcher for the `zinn` command in zinnector.",
    keywords: ["deploy", "hosting", "cli", "vibe-coding", "lovable", "bolt", "zinn"],
    homepage: "https://zinndeploy.com",
    bugs: parent.bugs,
    repository: parent.repository,
    license: parent.license,
    author: parent.author,
    type: "module",
    bin: { zinn: "./zinn.js" },
    files: ["zinn.js", "README.md", "LICENSE"],
    engines: parent.engines,
    dependencies: { zinnector: v },
    publishConfig: { access: "public" },
  };
}

export const LAUNCHER = `#!/usr/bin/env node
// Runs the \`zinn\` command shipped in zinnector (same version). See https://zinndeploy.com
import "zinnector/dist/zinn.js";
`;

const README = `# @zinn-digital/zinn

Deploy the app your AI coder wrote, from its pushed git repository:

\`\`\`sh
npx @zinn-digital/zinn deploy
\`\`\`

With no account, Zinn Deploy builds your pushed public repository and keeps it live for 24 hours,
then prints a link that keeps the app in a free account. Signed in (\`npx zinnector login\`),
\`zinn deploy\` can also upload a folder with no git, and \`zinn dev\` runs the app locally with
the live app's environment.

This package is a thin launcher for the \`zinn\` command in
[zinnector](https://www.npmjs.com/package/zinnector), at the same version.
Docs: https://zinndeploy.com
`;

if (import.meta.url === `file://${process.argv[1]}`) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, "package.json"),
    JSON.stringify(zinnPackageJson(version), null, 2) + "\n",
  );
  writeFileSync(join(out, "zinn.js"), LAUNCHER, { mode: 0o755 });
  writeFileSync(join(out, "README.md"), README);
  copyFileSync(join(cli, "LICENSE"), join(out, "LICENSE"));
  if (process.argv.includes("--no-pack")) {
    process.stdout.write(out + "\n");
    process.exit(0);
  }
  const packed = execFileSync("npm", ["pack", "--json", "--pack-destination", out], {
    cwd: out,
    encoding: "utf8",
  });
  const name = JSON.parse(packed)[0].filename;
  process.stdout.write(join(out, name) + "\n");
}
