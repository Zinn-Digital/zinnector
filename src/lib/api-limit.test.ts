import { afterEach, describe, expect, it, vi } from "vitest";
import { ZinnApi } from "./api.js";
import { ApiError } from "./errors.js";

// ZDGROW-B r16: a signed-out `zinn deploy` over its daily trial allowance got a 429 the CLI
// treated as a short rate window: it retried with backoff and then said "The CLI already
// retried with backoff … wait a minute, then re-run", burying the engine's own sentence.

const SAID = "This address has started 3 free trials today. Sign up free to keep deploying.";

function respond429(code: string): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ error: { code, message: SAID, request_id: "req_t" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("a daily-limit 429 is not retried", () => {
  // The engine upper-cases the wire code (containers/views.py _api_error), so only these reach us.
  for (const code of ["TRIAL_LIMIT", "TRIALS_FULL"]) {
    it(`${code}: one request, the server's sentence, no retry claim`, async () => {
      const fetchMock = respond429(code);
      const err = await ZinnApi.anonymous()
        .post("/v1/public/deploy/trial", { git_url: "https://github.com/a/b" })
        .catch((e: unknown) => e);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(ApiError);
      const e = err as ApiError;
      expect(e.status).toBe(429);
      expect(e.detail).toBe(SAID);
      expect(e.detail).not.toContain("retried");
      expect(e.remedy).not.toContain("wait a minute");
      expect(e.exitCode).not.toBe(0);
    }, 15_000);
  }

  it("a plain rate-limit 429 is still retried", async () => {
    const fetchMock = respond429("RATE_LIMITED");
    const err = await ZinnApi.anonymous()
      .post("/v1/public/x", {})
      .catch((e: unknown) => e);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect((err as ApiError).remedy).toContain("wait a minute");
  }, 15_000);
});
