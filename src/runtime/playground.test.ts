import { describe, it, expect } from "vitest";
import { installInvocation, PLAYGROUND_VERSION, PLAYGROUND_ROOT } from "./playground.js";
import type { NodeToolchain } from "./node.js";

/**
 * The process that installs the runtime, asserted by shape.
 *
 * This is the call that threw `spawn EINVAL` on the owner's Windows PC in 0.1.1. It
 * cannot be executed here — the suite runs on Linux and the install is 570 MB — so the
 * test pins what the process IS: a node binary running npm's JavaScript entry point,
 * with every argument passed as one argument and nothing for a shell to re-parse.
 */
describe("installInvocation", () => {
  const windows: NodeToolchain = {
    node: "C:\\Program Files\\nodejs\\node.exe",
    npmCli: "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
    managed: false,
    version: "v24.20.0",
  };

  it("runs npm as `node npm-cli.js`, never as npm or npm.cmd", () => {
    const { file, args } = installInvocation(windows);
    expect(file).toBe(windows.node);
    expect(args[0]).toBe(windows.npmCli);
    expect(file).not.toMatch(/\.(cmd|bat)$/i);
    expect(file).not.toBe("npm");
    for (const a of args) expect(a).not.toMatch(/\.(cmd|bat)$/i);
  });

  it("installs the pinned runtime into the CLI's own cache, not the project", () => {
    const { args } = installInvocation(windows);
    expect(args).toContain("install");
    expect(args).toContain(`@wp-playground/cli@${PLAYGROUND_VERSION}`);
    expect(args[args.indexOf("--prefix") + 1]).toBe(PLAYGROUND_ROOT);
  });

  it("uses whichever node the toolchain resolved — a managed Node 24 on a Node 26 machine", () => {
    const managed: NodeToolchain = {
      node: "/home/u/.cache/zinnector/node/node-v24.20.0-linux-x64/bin/node",
      npmCli:
        "/home/u/.cache/zinnector/node/node-v24.20.0-linux-x64/lib/node_modules/npm/bin/npm-cli.js",
      managed: true,
      version: "v24.20.0",
    };
    const { file, args } = installInvocation(managed);
    expect(file).toBe(managed.node);
    expect(args[0]).toBe(managed.npmCli);
  });
});
