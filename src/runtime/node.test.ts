import { describe, it, expect } from "vitest";
import {
  latestOnLine,
  managedNodeAsset,
  needsManagedNode,
  npmCliCandidates,
  shasumFor,
  MANAGED_NODE_MAJOR,
  NODE_ABIS_WITH_RUNTIME_PREBUILTS,
} from "./node.js";

/**
 * The Windows crash cannot be reproduced here — this suite runs on Linux — so what is
 * asserted is the SHAPE of every decision that led to it, on inputs that stand in for
 * the machines involved. The ABI numbers are from nodejs.org/dist/index.json
 * (`modules`), measured 2026-09-06.
 */
describe("needsManagedNode — which Node runs the WordPress runtime", () => {
  it("lets Node 24 (ABI 137) and Node 25 (ABI 141) run it themselves", () => {
    expect(needsManagedNode(137)).toBe(false);
    expect(needsManagedNode(141)).toBe(false);
  });

  it("fetches a managed Node for Node 26 (ABI 147) — the owner's winget install", () => {
    // fs-ext-extra-prebuilt ships nothing for ABI 147; without this the runtime install
    // falls back to node-gyp and ends in "You need to install Visual Studio".
    expect(needsManagedNode(147)).toBe(true);
  });

  it("does not trust an ABI it has never measured, in either direction", () => {
    expect(needsManagedNode(999)).toBe(true);
    expect(needsManagedNode(NaN)).toBe(true);
  });

  it("keeps the measured set explicit and small", () => {
    // Adding an ABI here is the ONE change that switches a new Node line off the managed
    // download. It must be a measurement of the prebuilt package, never a guess.
    expect([...NODE_ABIS_WITH_RUNTIME_PREBUILTS].sort()).toEqual([137, 141]);
    expect(MANAGED_NODE_MAJOR).toBe(24);
  });
});

describe("npmCliCandidates — npm is run as `node npm-cli.js`, never as npm.cmd", () => {
  it("finds npm beside node.exe on Windows, as every installer lays it out", () => {
    const [first] = npmCliCandidates("C:\\Program Files\\nodejs\\node.exe", "win32");
    expect(first).toBe("C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js");
  });

  it("finds npm under lib/ beside bin/ on Unix", () => {
    const candidates = npmCliCandidates("/usr/local/bin/node", "linux");
    expect(candidates[0]).toBe("/usr/local/lib/node_modules/npm/bin/npm-cli.js");
  });

  it("never proposes a .cmd, a .bat, or a bare `npm`", () => {
    for (const platform of ["win32", "linux", "darwin"]) {
      for (const c of npmCliCandidates("/x/bin/node", platform)) {
        expect(c).toMatch(/npm-cli\.js$/);
        expect(c).not.toMatch(/\.(cmd|bat)$/i);
      }
    }
  });
});

describe("managedNodeAsset — the nodejs.org download for this machine", () => {
  it("asks for the .zip on Windows and finds node.exe and npm inside it", () => {
    const a = managedNodeAsset("v24.20.0", "win32", "x64");
    expect(a.file).toBe("node-v24.20.0-win-x64.zip");
    expect(a.node).toBe("node-v24.20.0-win-x64\\node.exe");
    expect(a.npmCli).toBe("node-v24.20.0-win-x64\\node_modules\\npm\\bin\\npm-cli.js");
  });

  it("asks for the .tar.gz on Linux and macOS, with bin/ and lib/ layouts", () => {
    const l = managedNodeAsset("v24.20.0", "linux", "arm64");
    expect(l.file).toBe("node-v24.20.0-linux-arm64.tar.gz");
    expect(l.node).toBe("node-v24.20.0-linux-arm64/bin/node");
    expect(l.npmCli).toBe("node-v24.20.0-linux-arm64/lib/node_modules/npm/bin/npm-cli.js");
    expect(managedNodeAsset("v24.20.0", "darwin", "arm64").file).toBe(
      "node-v24.20.0-darwin-arm64.tar.gz",
    );
  });

  it("refuses a platform nodejs.org does not publish, with a remedy, rather than guessing a URL", () => {
    expect(() => managedNodeAsset("v24.20.0", "freebsd", "x64")).toThrow(/no Node 24 download/);
    expect(() => managedNodeAsset("v24.20.0", "linux", "ia32")).toThrow(/no Node 24 download/);
  });
});

describe("latestOnLine — the newest release on the managed line", () => {
  const index = [
    { version: "v26.8.1" },
    { version: "v25.9.0" },
    { version: "v24.20.0" },
    { version: "v24.19.0" },
  ];

  it("picks the newest 24.x and not the newest release overall", () => {
    expect(latestOnLine(index, 24)).toBe("v24.20.0");
  });

  it("returns null rather than a different major when the line is absent", () => {
    expect(latestOnLine([{ version: "v26.8.1" }], 24)).toBeNull();
  });

  it("does not match v240 when asked for v24", () => {
    expect(latestOnLine([{ version: "v240.0.0" }], 24)).toBeNull();
  });
});

describe("shasumFor — the checksum the download must match", () => {
  const body = ["aaaa  node-v24.20.0-linux-x64.tar.gz", "BBBB  node-v24.20.0-win-x64.zip", ""].join(
    "\n",
  );

  it("reads the entry for the exact file, lower-cased", () => {
    expect(shasumFor(body, "node-v24.20.0-win-x64.zip")).toBe("bbbb");
  });

  it("returns null for a file with no entry — never a hash from a neighbouring line", () => {
    expect(shasumFor(body, "node-v24.20.0-win-arm64.zip")).toBeNull();
  });
});
