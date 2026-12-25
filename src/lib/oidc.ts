import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { ZinnectorError } from "./errors.js";

/**
 * Signing in as a PERSON — the OAuth 2.0 Device Authorization Grant (RFC 8628) against the
 * platform's identity provider, with PKCE (RFC 7636).
 *
 * ── Why a second way to sign in exists ──────────────────────────────────────
 * An API key belongs to an ORGANISATION. That is right for CI and for an owner scripting
 * their own estate, and it is exactly wrong for the developer an owner has lent ONE site
 * to: a key is never narrowed to a site (the engine says so in as many words), so handing a
 * contractor a key would hand them everything. A per-site collaborator therefore signs in
 * with their OWN account, gets a token that names THEM, and the engine narrows every
 * request to the sites they were granted — and audit-logs every action under their name.
 *
 * ── Why the device flow ──────────────────────────────────────────────────────
 * A CLI has no redirect URI it can promise to be listening on, and it may be running over
 * SSH with no browser at all. The device flow asks the person to open a URL — on ANY
 * device — and type a short code; the CLI polls until they have. The `cli` client on the
 * realm is public and device-flow-enabled for precisely this (`identity/keycloak`).
 *
 * ⛔ No secret is ever read from argv, and no token ever appears in one: the device code is
 * posted in a body, the resulting tokens go to the config file (mode 600), and the browser
 * is opened with a URL that carries only the one-time user code.
 */

export const DEFAULT_ISSUER = "https://auth.zinndigital.com/realms/zinn";
export const CLI_CLIENT_ID = "cli";
/** `openid` for the identity, `profile email` so `/v1/me` has a name to show. */
export const SCOPE = "openid profile email";

export interface Endpoints {
  device_authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
}

export interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  token_type?: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** PKCE: a random verifier and its S256 challenge, both base64url (RFC 7636 section 4). */
export function pkce(random: (n: number) => Buffer = randomBytes): {
  verifier: string;
  challenge: string;
} {
  const verifier = random(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export async function discover(issuer: string, fetchImpl: FetchLike = fetch): Promise<Endpoints> {
  const base = issuer.replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/.well-known/openid-configuration`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new ZinnectorError({
      message: "could not reach the sign-in service",
      detail: `${base}/.well-known/openid-configuration answered ${res.status}.`,
      remedy: "zinnector login --api-key",
    });
  }
  const doc = (await res.json()) as Partial<Endpoints>;
  if (!doc.device_authorization_endpoint || !doc.token_endpoint) {
    throw new ZinnectorError({
      message: "the sign-in service does not offer device sign-in",
      detail: `${base} publishes no device_authorization_endpoint, so a browser sign-in is not possible here.`,
      remedy: "zinnector login --api-key",
    });
  }
  return {
    device_authorization_endpoint: doc.device_authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    ...(doc.revocation_endpoint ? { revocation_endpoint: doc.revocation_endpoint } : {}),
  };
}

/**
 * End a browser sign-in on the identity provider, not only on this machine (RFC 7009).
 * Returns whether the provider confirmed it — a `false` is reported, never swallowed.
 */
export async function revokeRefreshToken(opts: {
  issuer: string;
  clientId: string;
  refreshToken: string;
  fetchImpl?: FetchLike;
}): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const endpoints = await discover(opts.issuer, fetchImpl);
    if (!endpoints.revocation_endpoint) return false;
    const res = await fetchImpl(
      endpoints.revocation_endpoint,
      form({
        client_id: opts.clientId,
        token: opts.refreshToken,
        token_type_hint: "refresh_token",
      }),
    );
    return res.ok;
  } catch {
    return false;
  }
}

function form(body: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(body).toString(),
  };
}

export async function startDeviceFlow(opts: {
  endpoints: Endpoints;
  clientId: string;
  challenge: string;
  fetchImpl?: FetchLike;
}): Promise<DeviceAuthorization> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(
    opts.endpoints.device_authorization_endpoint,
    form({
      client_id: opts.clientId,
      scope: SCOPE,
      code_challenge: opts.challenge,
      code_challenge_method: "S256",
    }),
  );
  const body = (await res.json().catch(() => ({}))) as Partial<DeviceAuthorization> & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !body.device_code || !body.user_code || !body.verification_uri) {
    throw new ZinnectorError({
      message: "the sign-in service refused to start a device sign-in",
      detail: body.error_description ?? body.error ?? `HTTP ${res.status}`,
      remedy: "zinnector login --api-key",
    });
  }
  return {
    device_code: body.device_code,
    user_code: body.user_code,
    verification_uri: body.verification_uri,
    verification_uri_complete: body.verification_uri_complete,
    expires_in: body.expires_in ?? 600,
    interval: body.interval ?? 5,
  };
}

/**
 * Poll the token endpoint until the person has signed in, or the code has expired.
 *
 * The three non-terminal answers RFC 8628 section 3.5 defines are honoured exactly: `authorization_pending`
 * keeps polling, `slow_down` adds five seconds to the interval (and keeps polling), and
 * anything else — `expired_token`, `access_denied`, a network error the caller did not
 * absorb — stops with the provider's own sentence.
 */
export async function pollForToken(opts: {
  endpoints: Endpoints;
  clientId: string;
  deviceCode: string;
  verifier: string;
  intervalSeconds: number;
  expiresInSeconds: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onTick?: (secondsLeft: number) => void;
}): Promise<TokenSet> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  let interval = Math.max(1, opts.intervalSeconds);
  const deadline = now() + opts.expiresInSeconds * 1000;

  while (now() < deadline) {
    await sleep(interval * 1000);
    opts.onTick?.(Math.max(0, Math.round((deadline - now()) / 1000)));
    const res = await fetchImpl(
      opts.endpoints.token_endpoint,
      form({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: opts.clientId,
        device_code: opts.deviceCode,
        code_verifier: opts.verifier,
      }),
    );
    const body = (await res.json().catch(() => ({}))) as Partial<TokenSet> & {
      error?: string;
      error_description?: string;
    };
    if (res.ok && body.access_token) {
      return {
        access_token: body.access_token,
        refresh_token: body.refresh_token,
        expires_in: body.expires_in,
        id_token: body.id_token,
        token_type: body.token_type,
      };
    }
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      interval += 5;
      continue;
    }
    throw new ZinnectorError({
      message:
        body.error === "access_denied"
          ? "the sign-in was declined"
          : body.error === "expired_token"
            ? "the sign-in code expired before it was used"
            : "the sign-in did not complete",
      detail: body.error_description ?? body.error ?? `HTTP ${res.status}`,
      remedy: "zinnector login",
    });
  }
  throw new ZinnectorError({
    message: "the sign-in code expired before it was used",
    detail: "Nothing was stored. Run login again for a fresh code.",
    remedy: "zinnector login",
  });
}

export async function refreshTokens(opts: {
  tokenEndpoint: string;
  clientId: string;
  refreshToken: string;
  fetchImpl?: FetchLike;
}): Promise<TokenSet> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(
    opts.tokenEndpoint,
    form({
      grant_type: "refresh_token",
      client_id: opts.clientId,
      refresh_token: opts.refreshToken,
    }),
  );
  const body = (await res.json().catch(() => ({}))) as Partial<TokenSet> & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !body.access_token) {
    throw new ZinnectorError({
      message: "your sign-in has expired",
      detail:
        body.error_description ??
        "The refresh token was not accepted — the session was ended, or it lapsed. Sign in again.",
      remedy: "zinnector login",
      exitCode: 77,
    });
  }
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token ?? opts.refreshToken,
    expires_in: body.expires_in,
    id_token: body.id_token,
    token_type: body.token_type,
  };
}

/**
 * The `exp` of a JWT, in epoch milliseconds, read WITHOUT verifying it.
 *
 * ⛔ Never used to trust anything — the engine verifies the signature on every request.
 * This exists only to refresh a little before the deadline rather than a little after,
 * so a long `zinnector pull` is not interrupted by a 401 half-way through.
 */
export function tokenExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")) as {
      exp?: number;
    };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Try to open a URL in the person's browser. Best effort: over SSH, in a container or on
 * a box with no desktop this quietly does nothing, and the URL has already been printed.
 */
export function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, shell: false });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* no browser to open; the URL is on screen */
  }
}
