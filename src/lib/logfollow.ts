// ZINNECTOR-AUDIT r4 (owner idea 2, "yes to all 5", 2026-12-23): `zinnector apps logs --follow`.
//
// The engine reads pod logs per request (GET /v1/containers/{id}/logs, nothing stored) and
// prefixes every line with its RFC 3339 timestamp. Following is a poll of a short
// `since_seconds` window; a window overlaps the last one on purpose (no line is lost between
// two polls), so each pod keeps the newest timestamp it printed and only newer lines print.

/** An RFC 3339 timestamp with its fraction padded to 9 digits, so plain string order is time
 * order (Kubernetes trims trailing zeros: `…:05.1Z` must sort after `…:05.09Z`). */
export function sortableStamp(stamp: string): string {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(stamp);
  if (!m) return "";
  return `${m[1]}.${(m[2] ?? "").padEnd(9, "0")}Z`;
}

export interface FollowStep {
  /** Lines newer than `last`, in order, timestamps kept. */
  lines: string[];
  /** The newest sortable timestamp seen (unchanged when nothing newer arrived). */
  last: string;
}

/** The lines of one pod's text that are newer than `last` (a sortable stamp, or "" for none). */
export function newerLines(text: string, last: string): FollowStep {
  const out: string[] = [];
  let newest = last;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const stamp = sortableStamp(line.split(" ", 1)[0] ?? "");
    // A line with no timestamp (a continuation cut by the byte limit) cannot be ordered:
    // print it only on the first read, never again on a later overlapping window.
    if (!stamp) {
      if (!last) out.push(line);
      continue;
    }
    // Compare with the stamp we STARTED from, so two new lines in the same nanosecond both print.
    if (!last || stamp > last) out.push(line);
    if (stamp > newest) newest = stamp;
  }
  return { lines: out, last: newest };
}

/** The window to ask for: the time since the last poll plus slack, at least 10 s, at most 1 h. */
export function sinceWindow(elapsedMs: number): number {
  return Math.min(3600, Math.max(10, Math.ceil(elapsedMs / 1000) + 5));
}
