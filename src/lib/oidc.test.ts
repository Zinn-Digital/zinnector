import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { pkce, pollForToken, refreshTokens, tokenExpiryMs, type Endpoints } from "./oidc.js";
import { ZinnectorError } from "./errors.js";

const endpoints: Endpoints = {
  device_authorization_endpoint: "https://idp.example/device",
  token_endpoint: "https://idp.example/token",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A scripted token endpoint: each call pops the next answer. */
function scripted(answers: Response[]) {
  const seen: URLSearchParams[] = [];
  const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
    seen.push(new URLSearchParams(String(init?.body ?? "")));
    const next = answers.shift();
    if (!next) throw new Error("no more scripted answers");
    return next;
  };
  return { fetchImpl, seen };
}

describe("pkce", () => {
  it("derives the S256 challenge from the verifier, base64url, no padding", () => {
    const { verifier, challenge } = pkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(challenge).not.toContain("=");
  });
});

describe("pollForToken", () => {
  it("keeps polling on authorization_pending, then returns the token set", async () => {
    const { fetchImpl, seen } = scripted([
      json(400, { error: "authorization_pending" }),
      json(400, { error: "authorization_pending" }),
      json(200, { access_token: "at", refresh_token: "rt", expires_in: 300 }),
    ]);
    const waits: number[] = [];
    const tokens = await pollForToken({
      endpoints,
      clientId: "cli",
      deviceCode: "dc",
      verifier: "v",
      intervalSeconds: 5,
      expiresInSeconds: 600,
      fetchImpl,
      sleep: async (ms) => {
        waits.push(ms);
      },
      now: (() => {
        let t = 0;
        return () => (t += 1000);
      })(),
    });
    expect(tokens.access_token).toBe("at");
    expect(tokens.refresh_token).toBe("rt");
    expect(waits).toEqual([5000, 5000, 5000]);
    // The device grant, the client, the device code AND the PKCE verifier, every time.
    for (const body of seen) {
      expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
      expect(body.get("client_id")).toBe("cli");
      expect(body.get("device_code")).toBe("dc");
      expect(body.get("code_verifier")).toBe("v");
    }
  });

  it("backs off by five seconds on slow_down, as RFC 8628 section 3.5 requires", async () => {
    const { fetchImpl } = scripted([
      json(400, { error: "slow_down" }),
      json(200, { access_token: "at" }),
    ]);
    const waits: number[] = [];
    await pollForToken({
      endpoints,
      clientId: "cli",
      deviceCode: "dc",
      verifier: "v",
      intervalSeconds: 5,
      expiresInSeconds: 600,
      fetchImpl,
      sleep: async (ms) => {
        waits.push(ms);
      },
      now: (() => {
        let t = 0;
        return () => (t += 1000);
      })(),
    });
    expect(waits).toEqual([5000, 10000]);
  });

  it("stops with the provider's sentence on access_denied — it does not keep polling", async () => {
    const { fetchImpl, seen } = scripted([
      json(400, { error: "access_denied", error_description: "declined by the user" }),
      json(200, { access_token: "never" }),
    ]);
    await expect(
      pollForToken({
        endpoints,
        clientId: "cli",
        deviceCode: "dc",
        verifier: "v",
        intervalSeconds: 1,
        expiresInSeconds: 600,
        fetchImpl,
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({
      message: "the sign-in was declined",
      detail: "declined by the user",
    });
    expect(seen).toHaveLength(1);
  });

  it("gives up when the code's lifetime is over, without a token", async () => {
    const { fetchImpl, seen } = scripted([json(400, { error: "authorization_pending" })]);
    let t = 0;
    await expect(
      pollForToken({
        endpoints,
        clientId: "cli",
        deviceCode: "dc",
        verifier: "v",
        intervalSeconds: 5,
        expiresInSeconds: 10,
        fetchImpl,
        sleep: async () => undefined,
        now: () => (t += 6000),
      }),
    ).rejects.toBeInstanceOf(ZinnectorError);
    expect(seen.length).toBeLessThanOrEqual(1);
  });
});

describe("refreshTokens", () => {
  it("keeps the old refresh token when the provider does not rotate it", async () => {
    const { fetchImpl, seen } = scripted([json(200, { access_token: "new", expires_in: 60 })]);
    const tokens = await refreshTokens({
      tokenEndpoint: endpoints.token_endpoint,
      clientId: "cli",
      refreshToken: "old-rt",
      fetchImpl,
    });
    expect(tokens.access_token).toBe("new");
    expect(tokens.refresh_token).toBe("old-rt");
    expect(seen[0]?.get("grant_type")).toBe("refresh_token");
  });

  it("is an authentication failure (exit 77) when the refresh token is refused", async () => {
    const { fetchImpl } = scripted([
      json(400, { error: "invalid_grant", error_description: "Session not active" }),
    ]);
    await expect(
      refreshTokens({
        tokenEndpoint: endpoints.token_endpoint,
        clientId: "cli",
        refreshToken: "dead",
        fetchImpl,
      }),
    ).rejects.toMatchObject({ exitCode: 77, detail: "Session not active" });
  });
});

describe("tokenExpiryMs", () => {
  it("reads exp from an unverified JWT payload and returns null for anything else", () => {
    const payload = Buffer.from(JSON.stringify({ exp: 1_800_000_000 })).toString("base64url");
    expect(tokenExpiryMs(`h.${payload}.s`)).toBe(1_800_000_000_000);
    expect(tokenExpiryMs("zdk_live_notajwt")).toBeNull();
    expect(tokenExpiryMs(`h.${Buffer.from("{}").toString("base64url")}.s`)).toBeNull();
  });
});
