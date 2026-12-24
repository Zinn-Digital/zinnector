import { describe, it, expect } from "vitest";
import { newerLines, sinceWindow, sortableStamp } from "./logfollow.js";

describe("apps logs --follow (owner idea 2)", () => {
  it("orders Kubernetes' trimmed fractions by time, not by text", () => {
    expect(sortableStamp("2026-12-24T00:00:05.1Z") > sortableStamp("2026-12-24T00:00:05.09Z")).toBe(
      true,
    );
    expect(sortableStamp("2026-12-24T00:00:05Z")).toBe("2026-12-24T00:00:05.000000000Z");
    expect(sortableStamp("not a stamp")).toBe("");
  });

  it("an overlapping window prints only what is new, and two lines in one instant both print", () => {
    const first = newerLines("2026-12-24T00:00:01.5Z boot\n2026-12-24T00:00:02Z ready\n", "");
    expect(first.lines).toEqual(["2026-12-24T00:00:01.5Z boot", "2026-12-24T00:00:02Z ready"]);
    const second = newerLines(
      "2026-12-24T00:00:02Z ready\n2026-12-24T00:00:03.1Z GET /\n2026-12-24T00:00:03.1Z GET /a\nno stamp\n",
      first.last,
    );
    expect(second.lines).toEqual(["2026-12-24T00:00:03.1Z GET /", "2026-12-24T00:00:03.1Z GET /a"]);
    expect(second.last).toBe("2026-12-24T00:00:03.100000000Z");
    const third = newerLines("2026-12-24T00:00:03.1Z GET /a\n", second.last);
    expect(third.lines).toEqual([]);
    expect(third.last).toBe(second.last);
  });

  it("asks for the time since the last poll plus slack, 10 s to 1 h", () => {
    expect(sinceWindow(2000)).toBe(10);
    expect(sinceWindow(30_000)).toBe(35);
    expect(sinceWindow(10 * 3_600_000)).toBe(3600);
  });
});
