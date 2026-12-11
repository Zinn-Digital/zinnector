import { describe, expect, it } from "vitest";
import {
  ageHours,
  chooseSeam,
  findDatabaseDump,
  newestRestorable,
  findDocroot,
  pickBackup,
  planArchive,
  skippedByReason,
} from "./pullplan.js";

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
  it("by default takes wp-content only, and never core or wp-config.php", () => {
    const plan = planArchive(FLEET, {
      full: false,
      uploads: true,
      database: false,
      liveConfig: false,
    });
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
    const plan = planArchive(FLEET, {
      full: false,
      uploads: false,
      database: false,
      liveConfig: false,
    });
    expect(plan?.take).not.toContain("www/wp-content/uploads/2026/09/a.jpg");
    expect(skippedByReason(plan!).uploads).toBe(1);
  });

  it("--full takes core too, and STILL not wp-config.php unless asked", () => {
    const plan = planArchive(FLEET, {
      full: true,
      uploads: true,
      database: false,
      liveConfig: false,
    });
    expect(plan?.take).toContain("www/wp-includes/version.php");
    expect(plan?.take).toContain("www/.htaccess");
    expect(plan?.take).not.toContain("www/wp-config.php");
    const withConfig = planArchive(FLEET, {
      full: true,
      uploads: true,
      database: false,
      liveConfig: true,
    });
    expect(withConfig?.take).toContain("www/wp-config.php");
  });

  // ── the database (W43-95) ─────────────────────────────────────────────────
  //
  // ⛔ The test that used to sit here asserted the OPPOSITE — *"the database dump is never
  // taken, whatever the flags"* — and it was correct about the code and wrong about the
  // product: a developer handed one site could pull its theme and had nothing to view it
  // against. It is replaced rather than deleted, because the property it was protecting is
  // still real and is now the `--no-database` case plus the `take`-list rule below.
  it("the dump is NEVER in the take list, because the take list is stripped to the docroot", () => {
    for (const database of [true, false]) {
      const plan = planArchive(FLEET, { full: true, uploads: true, database, liveConfig: true });
      expect(plan?.take).not.toContain("dump.sql");
    }
  });

  it("by default the dump is planned, out of band, and is not reported as skipped", () => {
    const plan = planArchive(FLEET, {
      full: false,
      uploads: true,
      database: true,
      liveConfig: false,
    });
    expect(plan?.database).toBe("dump.sql");
    expect(skippedByReason(plan!).database).toBe(0);
  });

  it("--no-database leaves it behind AND says so, so the two are told apart", () => {
    const plan = planArchive(FLEET, {
      full: false,
      uploads: true,
      database: false,
      liveConfig: false,
    });
    expect(plan?.database).toBeNull();
    // ⭐ The reason is what lets `pull` print "left behind by --no-database" rather than
    // "this archive holds no database dump". Both produce `database: null`; only one of
    // them is the developer's own choice, and telling somebody their archive was empty when
    // they asked for it to be skipped sends them to take a fresh backup for nothing.
    expect(skippedByReason(plan!).database).toBe(1);
  });

  it("an archive with no dump is null with NO skip reason — a third, distinguishable state", () => {
    const noDump = FLEET.filter((e) => e !== "dump.sql");
    const plan = planArchive(noDump, {
      full: false,
      uploads: true,
      database: true,
      liveConfig: false,
    });
    expect(plan?.database).toBeNull();
    expect(skippedByReason(plan!).database).toBe(0);
  });
});

describe("findDatabaseDump", () => {
  it("finds the platform's dump beside the document root", () => {
    expect(findDatabaseDump(FLEET, "www/")).toBe("dump.sql");
  });

  it("takes a .sql.gz as readily as a .sql", () => {
    expect(findDatabaseDump(["backup.sql.gz", "www/wp-content/x.php"], "www/")).toBe(
      "backup.sql.gz",
    );
  });

  // ⛔⛔ The defect this exists to stop, and it is worse than finding nothing. A WordPress
  // site's own wp-content routinely holds .sql files that are NOT its database — a plugin's
  // schema fixture, a backup plugin's own six-month-old export. Handing one of those to a
  // developer as "your site's database" IMPORTS SUCCESSFULLY and leaves them a site that
  // looks like theirs with the content missing, which is indistinguishable from a bug in
  // their own work.
  it("never mistakes a .sql file INSIDE the site for the site's database", () => {
    const entries = [
      "www/wp-content/plugins/some-plugin/schema.sql",
      "www/wp-content/uploads/backups/old-export.sql.gz",
      "www/wp-content/themes/mine/style.css",
    ];
    expect(findDatabaseDump(entries, "www/")).toBeNull();
  });

  it("is deterministic when several qualify — a tar listing's order is not a contract", () => {
    const a = findDatabaseDump(["z/deep/b.sql", "a.sql", "m.sql"], "www/");
    const b = findDatabaseDump(["m.sql", "z/deep/b.sql", "a.sql"], "www/");
    expect(a).toBe("a.sql");
    expect(b).toBe(a);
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

// ── W43-95: the older archive is a FALLBACK, not a dead end ──────────────────
//
// ⛔⛔ Measured on production by walking the product as the person it is for: a site shared
// with a developer had FIVE restorable backups, the newest 36.1 hours old against
// `--max-age`'s 24-hour default. `pull` correctly found nothing in the window and then
// insisted on taking a fresh backup — which the `editor` role, the one the sharing screen
// tells an owner to give a developer, may not do. The command died with "your account is not
// allowed to do that" while holding a perfectly good archive.
describe("newestRestorable", () => {
  const row = (id: string, finished: string | null, restorable = true) => ({
    id,
    status: "stored",
    restorable,
    finished_at: finished,
    created_at: finished ?? "2026-09-01T00:00:00Z",
    size_bytes: 1,
  });

  it("finds the newest usable archive however old it is — the whole point", () => {
    const rows = [
      row("old", "2026-09-01T00:00:00Z"),
      row("newest", "2026-09-14T00:00:00Z"),
      row("middle", "2026-09-10T00:00:00Z"),
    ];
    expect(newestRestorable(rows)?.id).toBe("newest");
    // ⭐ And `pickBackup` still refuses it for the window — the two answer different
    // questions, and conflating them is what produced the dead end.
    expect(
      pickBackup(rows, { fresh: false, maxAgeHours: 24, now: Date.parse("2026-09-15T12:00:00Z") }),
    ).toBeNull();
  });

  it("never returns an archive that cannot be restored, or one that never finished", () => {
    expect(newestRestorable([row("a", "2026-09-14T00:00:00Z", false)])).toBeNull();
    expect(newestRestorable([row("b", null)])).toBeNull();
    expect(newestRestorable([])).toBeNull();
  });

  it("is deterministic when two finish in the same second", () => {
    const same = "2026-09-14T00:00:00Z";
    expect(newestRestorable([row("b", same), row("a", same)])?.id).toBe("a");
    expect(newestRestorable([row("a", same), row("b", same)])?.id).toBe("a");
  });
});

describe("ageHours", () => {
  it("is the age a person would state, and never negative", () => {
    const now = Date.parse("2026-09-15T12:00:00Z");
    expect(ageHours({ finished_at: "2026-09-14T00:00:00Z" } as never, now)).toBe(36);
    // ⛔ A clock that disagrees with the platform's must not print "-2 hours ago", which
    // reads as a bug in the archive rather than in the clock.
    expect(ageHours({ finished_at: "2026-09-15T14:00:00Z" } as never, now)).toBe(0);
    expect(ageHours({ finished_at: null } as never, now)).toBe(0);
  });
});
