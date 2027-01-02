import { afterEach, describe, expect, it, vi } from "vitest";
import { ZinnApi } from "./api.js";
import { ApiError } from "./errors.js";

// MOBILEAPP-B r67, seen live in 0.1.22: Cloudflare refused the customer's own token and the CLI
// said "your API key does not carry the permission for that" and advised a new Zinn key.

const SAID = "Cloudflare did not accept that token.";

async function refused(code: string): Promise<ApiError> {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code, message: SAID, request_id: "req_t" } }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
  const err = await ZinnApi.anonymous()
    .post("/v1/x", {})
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

afterEach(() => vi.unstubAllGlobals());

describe("a 403 names whose key was refused", () => {
  it("Cloudflare's refusal points at the Cloudflare token, never at the Zinn key", async () => {
    const e = await refused("CLOUDFLARE_AUTH");
    expect(e.message).toContain("Cloudflare");
    expect(e.message).not.toContain("your API key");
    expect(e.detail).toContain(SAID);
    expect(e.detail).not.toContain("Re-create it");
    expect(e.remedy).toContain("dash.cloudflare.com");
  });

  it("any other 403 still explains the Zinn key's permission", async () => {
    const e = await refused("FORBIDDEN");
    expect(e.message).not.toContain("Cloudflare");
    expect(e.remedy).not.toContain("dash.cloudflare.com");
  });
});
