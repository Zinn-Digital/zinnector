import { describe, it, expect } from "vitest";
import {
  parseVersion,
  compareMajorMinor,
  formatMajorMinor,
  preflight,
  summarise,
  checkPhpVersion,
  checkDisk,
  checkInodes,
  checkPhpSwitchable,
  checkPhpEol,
  checkSlotReady,
  checkDeployPath,
  checkWordPress,
  checkPhpApplied,
  type LocalEnvironment,
  type SlotEnvironment,
} from "./compare.js";

/**
 * These tests are the reason pre-flight can be trusted.
 *
 * The comparison is a pure function, so every interesting pair of environments
 * can be asserted without a network, a container or a site — which means the
 * assertions are about the RULE, not about whatever a test fixture happened to
 * return that day.
 */

const local = (over: Partial<LocalEnvironment> = {}): LocalEnvironment => ({
  php: "8.3.11",
  phpExtensions: ["json", "mbstring"],
  phpExtensionsKnown: true,
  wordpress: "6.8",
  bytes: 50 * 1024 * 1024,
  files: 1_000,
  runtime: "playground",
  ...over,
});

const slot = (over: Partial<SlotEnvironment> = {}): SlotEnvironment => ({
  php: "8.3.9",
  phpAvailable: ["8.1", "8.2", "8.3"],
  phpApplied: true,
  diskUsedMb: 100,
  diskLimitMb: 10_000,
  inodesUsed: 1_000,
  inodesLimit: 250_000,
  wordpress: "6.8",
  ready: true,
  deployTarget: "fleet",
  features: [],
  repoConnected: true,
  ...over,
});

describe("parseVersion", () => {
  it("reads major, minor and patch", () => {
    expect(parseVersion("8.3.11")).toEqual({ major: 8, minor: 3, patch: 11 });
  });

  it("defaults the parts that are absent to zero", () => {
    expect(parseVersion("8")).toEqual({ major: 8, minor: 0, patch: 0 });
    expect(parseVersion("8.1")).toEqual({ major: 8, minor: 1, patch: 0 });
  });

  it("tolerates a distribution suffix", () => {
    expect(parseVersion("8.3.11-1~deb12u1")).toEqual({ major: 8, minor: 3, patch: 11 });
  });

  it("returns null rather than guessing at nonsense", () => {
    expect(parseVersion("latest")).toBeNull();
    expect(parseVersion("")).toBeNull();
    expect(parseVersion(null)).toBeNull();
    expect(parseVersion(undefined)).toBeNull();
  });
});

describe("compareMajorMinor", () => {
  it("ignores the patch level", () => {
    const a = parseVersion("8.3.1")!;
    const b = parseVersion("8.3.99")!;
    expect(compareMajorMinor(a, b)).toBe(0);
  });

  it("orders by major first", () => {
    expect(compareMajorMinor(parseVersion("7.4")!, parseVersion("8.0")!)).toBe(-1);
    expect(compareMajorMinor(parseVersion("8.0")!, parseVersion("7.4")!)).toBe(1);
  });

  it("orders by minor when the major matches", () => {
    expect(compareMajorMinor(parseVersion("8.1")!, parseVersion("8.3")!)).toBe(-1);
    expect(compareMajorMinor(parseVersion("8.3")!, parseVersion("8.1")!)).toBe(1);
  });

  it("does not compare minors as strings", () => {
    // "10" < "9" lexically, which is the classic way this goes wrong.
    expect(compareMajorMinor(parseVersion("8.10")!, parseVersion("8.9")!)).toBe(1);
  });
});

describe("formatMajorMinor", () => {
  it("drops the patch", () => {
    expect(formatMajorMinor(parseVersion("8.3.11")!)).toBe("8.3");
  });
});

describe("checkPhpVersion — the check the owner asked for by name", () => {
  it("passes when major.minor match despite different patches", () => {
    const f = checkPhpVersion(local({ php: "8.3.11" }), slot({ php: "8.3.2" }));
    expect(f.severity).toBe("pass");
  });

  it("grades a MAJOR mismatch high", () => {
    const f = checkPhpVersion(local({ php: "8.3" }), slot({ php: "7.4" }));
    expect(f.severity).toBe("high");
    expect(f.title).toContain("8.3");
    expect(f.title).toContain("7.4");
  });

  it("grades a MINOR mismatch medium, not high", () => {
    // Grading everything `high` teaches people to pass --force without reading,
    // so this distinction is load-bearing rather than cosmetic.
    const f = checkPhpVersion(local({ php: "8.3" }), slot({ php: "8.1" }));
    expect(f.severity).toBe("medium");
  });

  it("reports unknown — never pass — when the local version is missing", () => {
    const f = checkPhpVersion(local({ php: null }), slot());
    expect(f.severity).toBe("unknown");
  });

  it("reports unknown — never pass — when the slot version is missing", () => {
    const f = checkPhpVersion(local(), slot({ php: null }));
    expect(f.severity).toBe("unknown");
  });

  it("says which side is newer", () => {
    expect(checkPhpVersion(local({ php: "8.3" }), slot({ php: "8.1" })).detail).toContain(
      "newer than",
    );
    expect(checkPhpVersion(local({ php: "8.1" }), slot({ php: "8.3" })).detail).toContain(
      "older than",
    );
  });

  it("always carries a remedy when it is not a pass", () => {
    const f = checkPhpVersion(local({ php: "8.3" }), slot({ php: "7.4" }));
    expect(f.remedy).toBeTruthy();
  });
});

describe("checkDisk", () => {
  it("fails high when the project does not fit", () => {
    const f = checkDisk(
      local({ bytes: 900 * 1024 * 1024 }),
      slot({ diskUsedMb: 200, diskLimitMb: 1000 }),
    );
    expect(f.severity).toBe("high");
  });

  it("warns low when the project uses most of what is left", () => {
    // 850 MB into 1000 MB free is 85% — over the 80% line, under the limit.
    const f = checkDisk(
      local({ bytes: 850 * 1024 * 1024 }),
      slot({ diskUsedMb: 0, diskLimitMb: 1000 }),
    );
    expect(f.severity).toBe("low");
  });

  it("passes when there is room", () => {
    const f = checkDisk(
      local({ bytes: 10 * 1024 * 1024 }),
      slot({ diskUsedMb: 0, diskLimitMb: 1000 }),
    );
    expect(f.severity).toBe("pass");
  });

  it("distinguishes 'no cap enforced' from 'no figures at all'", () => {
    // Both have diskLimitMb === null, and they are DIFFERENT answers: one is a
    // fact about the plan, the other is a blind instrument (CLAUDE.md §2.44).
    expect(checkDisk(local(), slot({ diskLimitMb: null, diskUsedMb: 42 })).severity).toBe("pass");
    expect(checkDisk(local(), slot({ diskLimitMb: null, diskUsedMb: null })).severity).toBe(
      "unknown",
    );
  });

  it("counts used space against the limit, not just the limit", () => {
    // 600 MB does not fit in a 1000 MB cap that already has 500 MB in it.
    const f = checkDisk(
      local({ bytes: 600 * 1024 * 1024 }),
      slot({ diskUsedMb: 500, diskLimitMb: 1000 }),
    );
    expect(f.severity).toBe("high");
  });
});

describe("checkInodes", () => {
  it("fails high when there are more files than the allowance left", () => {
    const f = checkInodes(local({ files: 60_000 }), slot({ inodesUsed: 0, inodesLimit: 50_000 }));
    expect(f.severity).toBe("high");
  });

  it("passes when the files fit", () => {
    expect(
      checkInodes(local({ files: 100 }), slot({ inodesUsed: 0, inodesLimit: 50_000 })).severity,
    ).toBe("pass");
  });

  it("is checked separately from disk, because a site can exhaust one and not the other", () => {
    // Tiny on disk, enormous in file count — the case that makes this its own check.
    const l = local({ bytes: 1024, files: 400_000 });
    const s = slot({ diskUsedMb: 0, diskLimitMb: 10_000, inodesUsed: 0, inodesLimit: 250_000 });
    expect(checkDisk(l, s).severity).toBe("pass");
    expect(checkInodes(l, s).severity).toBe("high");
  });

  it("distinguishes 'no cap' from 'no figures'", () => {
    expect(checkInodes(local(), slot({ inodesLimit: null, inodesUsed: 5 })).severity).toBe("pass");
    expect(checkInodes(local(), slot({ inodesLimit: null, inodesUsed: null })).severity).toBe(
      "unknown",
    );
  });
});

describe("checkPhpSwitchable", () => {
  it("passes when the slot offers the local version", () => {
    expect(
      checkPhpSwitchable(local({ php: "8.3.9" }), slot({ phpAvailable: ["8.1", "8.3"] })).severity,
    ).toBe("pass");
  });

  it("warns when it does not", () => {
    expect(
      checkPhpSwitchable(local({ php: "8.5" }), slot({ phpAvailable: ["8.1", "8.3"] })).severity,
    ).toBe("medium");
  });

  it("is unknown when the slot listed nothing — an empty list is not 'nothing available'", () => {
    expect(checkPhpSwitchable(local(), slot({ phpAvailable: [] })).severity).toBe("unknown");
  });

  it("matches on major.minor, so a patch-level entry still counts as offered", () => {
    expect(
      checkPhpSwitchable(local({ php: "8.3.11" }), slot({ phpAvailable: ["8.3.2"] })).severity,
    ).toBe("pass");
  });
});

describe("checkPhpEol", () => {
  it("warns about a version past end of life", () => {
    expect(checkPhpEol(slot({ php: "7.4" })).severity).toBe("medium");
  });

  it("passes a supported version", () => {
    expect(checkPhpEol(slot({ php: "8.3" })).severity).toBe("pass");
  });

  it("treats the boundary version itself as supported", () => {
    expect(checkPhpEol(slot({ php: "8.1" })).severity).toBe("pass");
  });

  it("is unknown when the slot reported no version", () => {
    expect(checkPhpEol(slot({ php: null })).severity).toBe("unknown");
  });
});

describe("checkPhpApplied", () => {
  it("passes when the machine confirmed it", () => {
    expect(checkPhpApplied(slot({ phpApplied: true })).severity).toBe("pass");
  });

  it("warns when the version is recorded but not applied", () => {
    expect(checkPhpApplied(slot({ phpApplied: false })).severity).toBe("medium");
  });

  it("is unknown when the platform did not say", () => {
    expect(checkPhpApplied(slot({ phpApplied: null })).severity).toBe("unknown");
  });
});

describe("checkSlotReady / checkDeployPath", () => {
  it("fails high when the slot has not finished provisioning", () => {
    expect(checkSlotReady(slot({ ready: false })).severity).toBe("high");
  });

  it("is unknown when readiness could not be read", () => {
    expect(checkSlotReady(slot({ ready: null })).severity).toBe("unknown");
  });

  it("fails high when no repository is connected — there is nothing to push", () => {
    expect(checkDeployPath(slot({ repoConnected: false })).severity).toBe("high");
  });

  it("is unknown when the deploy configuration could not be read", () => {
    // ⛔ This must NOT collapse into `false`. "No repo" and "could not look"
    // lead to different actions, and only one of them is the user's problem.
    expect(checkDeployPath(slot({ repoConnected: null })).severity).toBe("unknown");
  });
});

describe("checkWordPress", () => {
  it("passes on a match", () => {
    expect(checkWordPress(local({ wordpress: "6.8" }), slot({ wordpress: "6.8.1" })).severity).toBe(
      "pass",
    );
  });

  it("notes a mismatch and says which way round it is", () => {
    expect(
      checkWordPress(local({ wordpress: "6.9" }), slot({ wordpress: "6.8" })).detail,
    ).toContain("ahead of the slot");
    expect(
      checkWordPress(local({ wordpress: "6.7" }), slot({ wordpress: "6.8" })).detail,
    ).toContain("downgrade");
  });

  it("is unknown when either side has no version", () => {
    expect(checkWordPress(local({ wordpress: null }), slot()).severity).toBe("unknown");
    expect(checkWordPress(local(), slot({ wordpress: null })).severity).toBe("unknown");
  });
});

describe("summarise", () => {
  it("sorts problems worst first", () => {
    const s = summarise(preflight(local({ php: "8.3" }), slot({ php: "7.4", ready: false })));
    expect(s.problems[0]?.severity).toBe("high");
  });

  it("counts unknowns separately from passes", () => {
    const s = summarise(preflight(local(), slot()));
    // Extensions are always `unknown` — the API does not publish the slot's
    // loaded extension set, so there is nothing to compare against.
    expect(s.unknown).toBeGreaterThan(0);
    expect(s.passed + s.unknown + s.problems.length).toBe(s.findings.length);
  });

  it("never counts an unknown as a pass", () => {
    const s = summarise(preflight(local({ php: null }), slot({ php: null })));
    const passes = s.findings.filter((f) => f.severity === "pass");
    expect(passes.every((f) => f.severity === "pass")).toBe(true);
    expect(s.passed).toBe(passes.length);
  });

  it("reports the worst severity present", () => {
    expect(summarise(preflight(local({ php: "8.3" }), slot({ php: "7.4" }))).worst).toBe("high");
  });

  it("reports `unknown` as the worst when there are no problems but something was unseen", () => {
    const s = summarise([
      { id: "a", severity: "pass", title: "fine" },
      { id: "b", severity: "unknown", title: "could not look" },
    ]);
    expect(s.worst).toBe("unknown");
    expect(s.problems).toHaveLength(0);
  });

  it("reports `pass` only when everything passed", () => {
    expect(summarise([{ id: "a", severity: "pass", title: "fine" }]).worst).toBe("pass");
  });
});

describe("preflight as a whole", () => {
  it("returns a finding for every check, with stable ids", () => {
    const findings = preflight(local(), slot());
    const ids = findings.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("php.version");
    expect(ids).toContain("disk.space");
    expect(ids).toContain("disk.inodes");
    expect(ids).toContain("deploy.path");
  });

  it("gives every non-passing finding a remedy the user can act on", () => {
    const findings = preflight(
      local({ php: "8.3", bytes: 999 * 1024 * 1024, files: 999_999 }),
      slot({ php: "7.4", ready: false, repoConnected: false, diskLimitMb: 100, inodesLimit: 100 }),
    );
    for (const f of findings) {
      if (f.severity !== "pass") expect(f.remedy, `${f.id} has no remedy`).toBeTruthy();
    }
  });

  it("is a pure function — the same inputs give the same findings", () => {
    expect(preflight(local(), slot())).toEqual(preflight(local(), slot()));
  });
});
