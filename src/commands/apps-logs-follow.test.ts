import { describe, it, expect, vi, afterEach } from "vitest";
import type { ZinnApi } from "../lib/api.js";
import { followLogs } from "./apps.js";

afterEach(() => vi.restoreAllMocks());

describe("zinnector apps logs --follow (owner idea 2)", () => {
  it("prints the tail, then only new lines from each short since_seconds window", async () => {
    const asked: Record<string, unknown>[] = [];
    const answers = [
      "2026-12-24T00:00:01Z boot\n2026-12-24T00:00:02Z ready\n",
      "2026-12-24T00:00:02Z ready\n2026-12-24T00:00:03Z GET /\n",
      "2026-12-24T00:00:03Z GET /\n",
    ];
    const api = {
      get: vi.fn(async (_path: string, q: Record<string, unknown>) => {
        asked.push(q);
        return { pods: [{ pod: "web-0", text: answers[asked.length - 1] ?? "" }] };
      }),
    } as unknown as ZinnApi;
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      out.push(String(s));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let polls = 0;
    await followLogs(api, { id: "a1", name: "shop" }, 50, false, {
      intervalMs: 0,
      stop: () => ++polls >= 6,
    });
    expect(asked[0]).toEqual({ lines: 50, since_seconds: undefined });
    expect(asked[1]?.since_seconds).toBe(10);
    expect(asked[1]?.lines).toBe(1000);
    expect(out.join("")).toBe(
      "2026-12-24T00:00:01Z boot\n2026-12-24T00:00:02Z ready\n2026-12-24T00:00:03Z GET /\n",
    );
  });
});
