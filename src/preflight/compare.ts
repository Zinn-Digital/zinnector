/**
 * Pre-flight: compare what you built against what you are about to deploy to.
 *
 * ⚖️ This is the feature the owner asked for by name: *"test things like
 * building in one php version and pushing to a site with a different one like
 * pre-flight checks to warn them before push that they can override and push
 * anyway"*.
 *
 * Two design rules follow from that sentence and neither is negotiable:
 *
 *   1. **It warns; it never blocks.** Every finding, including the worst one,
 *      is overridable with `--force`. A tool that refuses to deploy gets
 *      uninstalled, and the developer knows things about their own site that we
 *      do not.
 *
 *   2. **"I could not check this" is its own outcome.** A check that cannot see
 *      its subject reports `unknown`, never `pass` — CLAUDE.md §2.44: the
 *      ambiguous value is always the reassuring one, and a false all-clear is
 *      acted on by doing nothing, so nobody looks again. A clean run therefore
 *      says "9 passed, 2 could not be checked", not "all clear".
 *
 * The whole comparison is a pure function of two plain objects so it can be
 * tested against every interesting pair without a network, a container or a
 * site.
 */

export type Severity = "high" | "medium" | "low" | "unknown" | "pass";

export interface Finding {
  /** Stable identifier — `--json` consumers and CI rules key off this. */
  id: string;
  severity: Severity;
  /** One line, lower case, no trailing full stop. */
  title: string;
  /** What was compared, with both values named. */
  detail?: string;
  /** What to do about it. Present on everything except `pass`. */
  remedy?: string;
}

export interface LocalEnvironment {
  /** PHP the local runtime actually reported, e.g. "8.3.11". Null when unprobed. */
  php: string | null;
  /** Extension names the local runtime reported. Empty array ≠ "none": see phpExtensionsKnown. */
  phpExtensions: string[];
  /** False when we could not enumerate extensions at all. */
  phpExtensionsKnown: boolean;
  /** WordPress version in the working copy, or null when not a WordPress project. */
  wordpress: string | null;
  /** Deployable payload size. */
  bytes: number;
  files: number;
  /** Which local runtime produced these figures. */
  runtime: string;
}

export interface SlotEnvironment {
  /** The site's effective PHP version. */
  php: string | null;
  /** Versions the site may switch to. Empty ≠ "none available". */
  phpAvailable: string[];
  /** Whether the platform confirmed the machine is actually running `php`. */
  phpApplied: boolean | null;
  /** Bytes free = limit − used. Null when the platform enforces no cap. */
  diskUsedMb: number | null;
  diskLimitMb: number | null;
  inodesUsed: number | null;
  inodesLimit: number | null;
  /** WordPress the slot reports, or null when it does not run WordPress. */
  wordpress: string | null;
  /** Whether the vendor reports the package setup as complete. */
  ready: boolean | null;
  deployTarget: string | null;
  /** Stable feature identifiers the slot advertises. */
  features: string[];
  /** Whether a git repository is connected — `push` needs one. */
  repoConnected: boolean | null;
}

/** PHP versions past end of life at the time of writing. Advisory only. */
const PHP_EOL_BELOW = "8.1";

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

/** Parse "8.3", "8.3.11", "8.3.11-1~deb" — anything else is null. */
export function parseVersion(v: string | null | undefined): ParsedVersion | null {
  if (!v) return null;
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: m[2] === undefined ? 0 : Number(m[2]),
    patch: m[3] === undefined ? 0 : Number(m[3]),
  };
}

/** -1, 0 or 1, comparing only major.minor — the axis that breaks a site. */
export function compareMajorMinor(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  return 0;
}

export function formatMajorMinor(v: ParsedVersion): string {
  return `${v.major}.${v.minor}`;
}

const MB = 1024 * 1024;

/**
 * Run every check. Order is stable so output and snapshots are stable.
 */
export function preflight(local: LocalEnvironment, slot: SlotEnvironment): Finding[] {
  return [
    checkPhpVersion(local, slot),
    checkPhpApplied(slot),
    checkPhpEol(slot),
    checkPhpSwitchable(local, slot),
    checkPhpExtensions(local),
    checkDisk(local, slot),
    checkInodes(local, slot),
    checkWordPress(local, slot),
    checkSlotReady(slot),
    checkDeployPath(slot),
  ];
}

export function checkPhpVersion(local: LocalEnvironment, slot: SlotEnvironment): Finding {
  const id = "php.version";
  const l = parseVersion(local.php);
  const s = parseVersion(slot.php);

  if (!l || !s) {
    return {
      id,
      severity: "unknown",
      title: "php version could not be compared",
      detail: !l
        ? "The local runtime did not report a PHP version."
        : "The slot did not report a PHP version.",
      remedy: !l ? "zinnector dev --once" : "zinnector sites",
    };
  }

  const cmp = compareMajorMinor(l, s);
  if (cmp === 0) {
    return {
      id,
      severity: "pass",
      title: `php ${formatMajorMinor(l)} matches the slot`,
    };
  }

  const direction = cmp > 0 ? "newer than" : "older than";
  // A major-version gap is the one that reliably breaks a site: 8.x → 7.x
  // removes syntax the code may already use. A minor gap is usually survivable
  // and is graded down accordingly, because grading everything `high` teaches
  // people to pass --force without reading.
  const severity: Severity = l.major !== s.major ? "high" : "medium";

  return {
    id,
    severity,
    title: `php ${formatMajorMinor(l)} locally, ${formatMajorMinor(s)} on the slot`,
    detail:
      `You built against PHP ${formatMajorMinor(l)}, which is ${direction} the ` +
      `PHP ${formatMajorMinor(s)} the slot runs. ` +
      (cmp > 0
        ? "Code that uses syntax or functions added after the slot's version will fatal at runtime, not at deploy time."
        : "The slot runs a newer PHP than you tested on; deprecations and removed functions surface as warnings or fatals in production."),
    remedy: `zinnector php ${formatMajorMinor(l)}`,
  };
}

export function checkPhpApplied(slot: SlotEnvironment): Finding {
  const id = "php.applied";
  if (slot.phpApplied === null) {
    return {
      id,
      severity: "unknown",
      title: "could not confirm the slot is running the php it reports",
      detail:
        "The platform did not say whether the machine was told about its PHP version and read back.",
      remedy: "zinnector status",
    };
  }
  if (slot.phpApplied) {
    return { id, severity: "pass", title: "the slot's machine confirms its php version" };
  }
  return {
    id,
    severity: "medium",
    title: "the slot's php version is desired, not yet applied",
    detail:
      "The platform has recorded the version but the machine serving the site has not confirmed it. A deploy now runs on the OLD version.",
    remedy: "zinnector status --watch",
  };
}

export function checkPhpEol(slot: SlotEnvironment): Finding {
  const id = "php.eol";
  const s = parseVersion(slot.php);
  const eol = parseVersion(PHP_EOL_BELOW);
  if (!s || !eol) {
    return {
      id,
      severity: "unknown",
      title: "could not tell whether the slot's php is supported",
      remedy: "zinnector status",
    };
  }
  if (compareMajorMinor(s, eol) < 0) {
    return {
      id,
      severity: "medium",
      title: `the slot runs php ${formatMajorMinor(s)}, which is past end of life`,
      detail:
        "An end-of-life PHP receives no security fixes. The platform keeps grandfathered versions running rather than forcing a migration, but new sites cannot select one.",
      remedy: "zinnector php --list",
    };
  }
  return { id, severity: "pass", title: `php ${formatMajorMinor(s)} is a supported version` };
}

export function checkPhpSwitchable(local: LocalEnvironment, slot: SlotEnvironment): Finding {
  const id = "php.switchable";
  const l = parseVersion(local.php);
  if (!l) {
    return {
      id,
      severity: "unknown",
      title: "no local php version to match",
      remedy: "zinnector dev --once",
    };
  }
  if (slot.phpAvailable.length === 0) {
    return {
      id,
      severity: "unknown",
      title: "the slot did not list the php versions it can switch to",
      remedy: "zinnector php --list",
    };
  }
  const want = formatMajorMinor(l);
  const offered = slot.phpAvailable.some((v) => {
    const p = parseVersion(v);
    return p !== null && formatMajorMinor(p) === want;
  });
  if (offered) {
    return { id, severity: "pass", title: `the slot can run php ${want}` };
  }
  return {
    id,
    severity: "medium",
    title: `the slot cannot switch to php ${want}`,
    detail: `Your local version is not offered for this site's product line. The slot offers: ${slot.phpAvailable.join(", ")}.`,
    remedy: `zinnector dev --php ${slot.phpAvailable[0] ?? ""}`.trim(),
  };
}

/**
 * Extensions are reported, never compared.
 *
 * ⛔ This is a deliberate `unknown`, not a gap waiting to be filled. The public
 * API exposes the slot's FEATURES (a stable capability list), not its loaded
 * PHP extension set — so there is nothing to compare the local list against.
 * Reporting a `pass` here would be exactly the false all-clear §2.44 is about:
 * the check would look green while being blind to its own subject.
 */
export function checkPhpExtensions(local: LocalEnvironment): Finding {
  const id = "php.extensions";
  if (!local.phpExtensionsKnown) {
    return {
      id,
      severity: "unknown",
      title: "local php extensions could not be enumerated",
      remedy: "zinnector dev --once",
    };
  }
  return {
    id,
    severity: "unknown",
    title: `${local.phpExtensions.length} local php extensions, slot set not exposed by the API`,
    detail:
      `Local: ${local.phpExtensions.slice(0, 12).join(", ")}${local.phpExtensions.length > 12 ? ", …" : ""}. ` +
      "The platform API publishes a slot's capability features, not its loaded extension list, so this cannot be compared and is reported rather than passed.",
    remedy: "zinnector wp 'php -m' --site <site>",
  };
}

export function checkDisk(local: LocalEnvironment, slot: SlotEnvironment): Finding {
  const id = "disk.space";
  if (slot.diskLimitMb === null) {
    return {
      id,
      severity: slot.diskUsedMb === null ? "unknown" : "pass",
      title:
        slot.diskUsedMb === null
          ? "the slot reported no disk figures"
          : "the slot enforces no disk cap",
      remedy: slot.diskUsedMb === null ? "zinnector status" : undefined,
    };
  }
  const usedMb = slot.diskUsedMb ?? 0;
  const freeMb = slot.diskLimitMb - usedMb;
  const needMb = local.bytes / MB;

  if (needMb > freeMb) {
    return {
      id,
      severity: "high",
      title: "this project is larger than the space left on the slot",
      detail: `The deployable tree is ${needMb.toFixed(0)} MB and the slot has ${freeMb.toFixed(0)} MB free (${usedMb.toFixed(0)} of ${slot.diskLimitMb} MB used).`,
      remedy: "zinnector quota --upgrade disk",
    };
  }
  if (needMb > freeMb * 0.8) {
    return {
      id,
      severity: "low",
      title: "this project will use most of the space left on the slot",
      detail: `${needMb.toFixed(0)} MB into ${freeMb.toFixed(0)} MB free.`,
      remedy: "zinnector quota",
    };
  }
  return {
    id,
    severity: "pass",
    title: `${needMb.toFixed(0)} MB fits in ${freeMb.toFixed(0)} MB free`,
  };
}

/**
 * Inodes deserve their own check because a site can exhaust them while well
 * under its disk cap — a WordPress tree is tens of thousands of small files,
 * and "disk is fine" is the reason nobody looks at this until a write fails.
 */
export function checkInodes(local: LocalEnvironment, slot: SlotEnvironment): Finding {
  const id = "disk.inodes";
  if (slot.inodesLimit === null) {
    return {
      id,
      severity: slot.inodesUsed === null ? "unknown" : "pass",
      title:
        slot.inodesUsed === null
          ? "the slot reported no file-count figures"
          : "the slot enforces no file-count cap",
      remedy: slot.inodesUsed === null ? "zinnector status" : undefined,
    };
  }
  const used = slot.inodesUsed ?? 0;
  const free = slot.inodesLimit - used;
  if (local.files > free) {
    return {
      id,
      severity: "high",
      title: "this project has more files than the slot has left",
      detail: `${local.files.toLocaleString()} files against ${free.toLocaleString()} free (${used.toLocaleString()} of ${slot.inodesLimit.toLocaleString()} used). A site can hit this limit while well under its disk cap.`,
      remedy: "zinnector quota --upgrade inodes",
    };
  }
  if (local.files > free * 0.8) {
    return {
      id,
      severity: "low",
      title: "this project will use most of the slot's remaining file allowance",
      detail: `${local.files.toLocaleString()} files into ${free.toLocaleString()} free.`,
      remedy: "zinnector quota",
    };
  }
  return {
    id,
    severity: "pass",
    title: `${local.files.toLocaleString()} files fit in ${free.toLocaleString()} free`,
  };
}

export function checkWordPress(local: LocalEnvironment, slot: SlotEnvironment): Finding {
  const id = "wordpress.version";
  if (local.wordpress === null || slot.wordpress === null) {
    return {
      id,
      severity: "unknown",
      title: "wordpress versions could not be compared",
      detail:
        local.wordpress === null
          ? "No WordPress version found in the working copy."
          : "The slot did not report a WordPress version.",
      remedy: "zinnector status",
    };
  }
  const l = parseVersion(local.wordpress);
  const s = parseVersion(slot.wordpress);
  if (!l || !s) {
    return {
      id,
      severity: "unknown",
      title: "wordpress versions could not be parsed",
      remedy: "zinnector status",
    };
  }
  const cmp = compareMajorMinor(l, s);
  if (cmp === 0) {
    return { id, severity: "pass", title: `wordpress ${formatMajorMinor(l)} matches the slot` };
  }
  return {
    id,
    severity: "low",
    title: `wordpress ${formatMajorMinor(l)} locally, ${formatMajorMinor(s)} on the slot`,
    detail:
      cmp > 0
        ? "Your working copy is ahead of the slot. A deploy that carries core files will effectively upgrade the live site."
        : "The slot is ahead of your working copy. Deploying core files would downgrade the live site.",
    remedy: "zinnector wp 'core version' --site <site>",
  };
}

export function checkSlotReady(slot: SlotEnvironment): Finding {
  const id = "slot.ready";
  if (slot.ready === null) {
    return {
      id,
      severity: "unknown",
      title: "could not tell whether the slot has finished provisioning",
      remedy: "zinnector status",
    };
  }
  if (slot.ready) return { id, severity: "pass", title: "the slot has finished provisioning" };
  return {
    id,
    severity: "high",
    title: "the slot has not finished provisioning",
    detail:
      "The hosting provider does not yet report this package's setup as complete. A deploy now may land on a half-built account.",
    remedy: "zinnector status --watch",
  };
}

export function checkDeployPath(slot: SlotEnvironment): Finding {
  const id = "deploy.path";
  if (slot.repoConnected === null) {
    return {
      id,
      severity: "unknown",
      title: "could not read the slot's deploy configuration",
      remedy: "zinnector status",
    };
  }
  if (slot.repoConnected) {
    return { id, severity: "pass", title: "a git repository is connected" };
  }
  return {
    id,
    severity: "high",
    title: "no git repository is connected to this slot",
    detail:
      `This site deploys from a connected repository (target: ${slot.deployTarget ?? "unknown"}). ` +
      "Until one is linked there is nothing for `zinnector push` to push.",
    remedy: "zinnector link --repo owner/name",
  };
}

export interface PreflightSummary {
  findings: Finding[];
  passed: number;
  unknown: number;
  /** Findings that are neither `pass` nor `unknown`, worst first. */
  problems: Finding[];
  worst: Severity;
}

const RANK: Record<Severity, number> = {
  high: 4,
  medium: 3,
  low: 2,
  unknown: 1,
  pass: 0,
};

export function summarise(findings: Finding[]): PreflightSummary {
  const problems = findings
    .filter((f) => f.severity !== "pass" && f.severity !== "unknown")
    .sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  const passed = findings.filter((f) => f.severity === "pass").length;
  const unknown = findings.filter((f) => f.severity === "unknown").length;
  const worst = problems[0]?.severity ?? (unknown > 0 ? "unknown" : "pass");
  return { findings, passed, unknown, problems, worst };
}
