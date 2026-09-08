import { describe, expect, it } from "vitest";
import { chooseSeam, findDocroot, pickBackup, planArchive, skippedByReason } from "./pullplan.js";

const repoOn = { connected: true, available: true, enabled: true, localCloneMatches: true };

describe("chooseSeam", () => {
  it("uses git only when the site syncs to a repository AND this is a clone of it", () => {
    expect(chooseSeam("auto", repoOn).seam).toBe("git");
    expect(chooseSeam("auto", { ...repoOn, localCloneMatches: false }).seam).toBe("backup");
    expect(chooseSeam("auto", { ...repoOn, enabled: false }).seam).toBe("backup");
    expect(chooseSeam("auto", { ...repoOn, available: false }).seam).toBe("backup");
    expect(chooseSeam("auto", { ...repoOn, connected: false }).seam).toBe("backup");
  });

  it("names a DIFFERENT reason for each way git is unavailable — the next step differs", () => {
    const reasons = new Set(
      [
        { ...repoOn, connected: false },
        { ...repoOn, available: false },
        { ...repoOn, enabled: false },
        { ...repoOn, localCloneMatches: false },
      ].map((facts) => chooseSeam("auto", facts).because),
    );
    expect(reasons.size).toBe(4);
  });

  it("obeys an explicit --via even when auto would disagree", () => {
    expect(chooseSeam("backup", repoOn).seam).toBe("backup");
    expect(chooseSeam("git", { ...repoOn, connected: false }).seam).toBe("git");
  });
});

const FLEET = [
  "dump.sql",
  "www/",
  "www/index.php",
  "www/wp-config.php",
  "www/wp-includes/version.php",
  "www/wp-admin/index.php",
  "www/wp-content/",
  "www/wp-content/themes/mine/style.css",
  "www/wp-content/plugins/mine/mine.php",
  "www/wp-content/uploads/2026/09/a.jpg",
  "www/.htaccess",
];

describe("findDocroot", () => {
  it("finds www/ in a fleet archive and the root of a flat one", () => {
    expect(findDocroot(FLEET)).toBe("www/");
    expect(findDocroot(["wp-content/themes/x/style.css", "index.php"])).toBe("");
    expect(findDocroot(["./site/wp-content/plugins/p/p.php"])).toBe("site/");
  });

  it("returns null when there is no WordPress content tree at all", () => {
    expect(findDocroot(["dump.sql", "www/index.html"])).toBeNull();
  });
});

describe("planArchive", () => {
  it("by default takes wp-content only, and never the database, core or wp-config.php", () => {
    const plan = planArchive(FLEET, { full: false, uploads: true, liveConfig: false });
    expect(plan).not.toBeNull();
    expect(plan?.strip).toBe(1);
    expect(plan?.take).toEqual([
      "www/wp-content/themes/mine/style.css",
      "www/wp-content/plugins/mine/mine.php",
      "www/wp-content/uploads/2026/09/a.jpg",
    ]);
    const counts = skippedByReason(plan!);
    expect(counts.database).toBe(1);
    expect(counts["live-config"]).toBe(1);
    expect(counts.core).toBe(3);
  });

  it("--no-uploads leaves the media behind and says so", () => {
    const plan = planArchive(FLEET, { full: false, uploads: false, liveConfig: false });
    expect(plan?.take).not.toContain("www/wp-content/uploads/2026/09/a.jpg");
    expect(skippedByReason(plan!).uploads).toBe(1);
  });

  it("--full takes core too, and STILL not wp-config.php unless asked", () => {
    const plan = planArchive(FLEET, { full: true, uploads: true, liveConfig: false });
    expect(plan?.take).toContain("www/wp-includes/version.php");
    expect(plan?.take).toContain("www/.htaccess");
    expect(plan?.take).not.toContain("www/wp-config.php");
    const withConfig = planArchive(FLEET, { full: true, uploads: true, liveConfig: true });
    expect(withConfig?.take).toContain("www/wp-config.php");
  });

  it("the database dump is never taken, whatever the flags", () => {
    for (const full of [true, false]) {
      const plan = planArchive(FLEET, { full, uploads: true, liveConfig: true });
      expect(plan?.take).not.toContain("dump.sql");
    }
  });
});

describe("pickBackup", () => {
  const now = Date.parse("2026-09-06T12:00:00Z");
  const rows = [
    {
      id: "old",
      status: "stored",
      restorable: true,
      finished_at: "2026-09-01T00:00:00Z",
      created_at: "",
      size_bytes: 1,
    },
    {
      id: "new",
      status: "stored",
      restorable: true,
      finished_at: "2026-09-06T06:00:00Z",
      created_at: "",
      size_bytes: 1,
    },
    {
      id: "run",
      status: "running",
      restorable: false,
      finished_at: null,
      created_at: "",
      size_bytes: 0,
    },
    // ⛔ The production shape a first version of this test did not have: a FAILED backup
    // carries a `finished_at` (the moment it failed), newer than every good one. A picker
    // that filters on the timestamp alone chooses it — and the mutation audit proved the
    // earlier fixture could not see that (its only unrestorable row had no timestamp).
    {
      id: "failed",
      status: "failed",
      restorable: false,
      finished_at: "2026-09-06T11:00:00Z",
      created_at: "",
      size_bytes: 0,
    },
  ];
  it("takes the newest restorable backup inside the age window", () => {
    expect(pickBackup(rows, { fresh: false, maxAgeHours: 24, now })?.id).toBe("new");
  });
  it("returns null — take a fresh one — when the newest is too old, or --fresh", () => {
    expect(pickBackup(rows, { fresh: false, maxAgeHours: 1, now })).toBeNull();
    expect(pickBackup(rows, { fresh: true, maxAgeHours: 24, now })).toBeNull();
  });
  it("never picks a backup that is not restorable, however new", () => {
    // The failed row is the NEWEST by timestamp; the answer must still be the stored one.
    expect(pickBackup(rows, { fresh: false, maxAgeHours: 24, now })?.id).toBe("new");
    expect(pickBackup([rows[2]!, rows[3]!], { fresh: false, maxAgeHours: 24, now })).toBeNull();
  });
});
