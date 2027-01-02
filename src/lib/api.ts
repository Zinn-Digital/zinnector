import { randomUUID } from "node:crypto";
import { ApiError, ZinnectorError } from "./errors.js";
import {
  DEFAULT_API,
  resolveCredentials,
  updateProfileTokens,
  type Credentials,
} from "./config.js";
import { discover, refreshTokens, tokenExpiryMs } from "./oidc.js";
import { log, pc } from "./ui.js";
import { VERSION } from "../version.js";

/**
 * The one place the CLI talks to the engine.
 *
 * Everything the tool can do is an operation in `openapi/openapi.yaml`.
 * This client deliberately holds NO knowledge of what the
 * endpoints mean — no allow-lists, no enums, no copies of server-side rules.
 * The spec's own note on `listWordPressCliCommands` says why: a client-side
 * copy is a second authority that starts identical and drifts, so the day a
 * command is added the stale client refuses what the engine runs happily.
 */

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  /** Send an Idempotency-Key so a retry after a lost response is not a second write. */
  idempotent?: boolean;
  /** Milliseconds. Deploys poll, so callers can shorten this. */
  timeoutMs?: number;
  /** Suppress the automatic retry (used by pollers that own their own loop). */
  noRetry?: boolean;
  /** The organisation an org-scoped call acts for (`X-Zinn-Org`, spec `ActiveOrg`). */
  org?: string;
}

/** The engine's error body (spec `Error.error`). */
interface EngineError {
  code?: string;
  message?: string;
  request_id?: string;
  details?: { field?: string; code?: string; message?: string }[];
  failure?: { status_url?: string; billing_url?: string; keys_url?: string; vendor_name?: string };
}

/** A not-found message that says nothing more than "not found". */
const GENERIC_NOT_FOUND =
  /^\s*(not found\.?|.*\bdoes not exist\b.*|.*\bnot in (your )?scope\b.*)\s*$/i;

export class ZinnApi {
  readonly base: string;
  private token: string;
  readonly credentials: Credentials;
  /** Whatever the last response said was left in the rate-limit window. */
  rateLimitRemaining: number | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(credentials: Credentials) {
    this.credentials = credentials;
    this.base = credentials.api.replace(/\/+$/, "");
    this.token = credentials.token;
  }

  /** True when the credential names a PERSON (browser sign-in) rather than an org key. */
  get isPerson(): boolean {
    return this.credentials.oidc !== undefined;
  }

  /**
   * Refresh a person's access token when it is about to lapse, or after a 401.
   *
   * ⛔ Once at a time: a `Promise.allSettled` fan-out (see `status`) would otherwise fire
   * six refreshes with one refresh token, and Keycloak rotates refresh tokens — the second
   * refresh would be refused and read as "signed out". One in-flight refresh is shared.
   */
  private async refreshIfNeeded(force = false): Promise<void> {
    const session = this.credentials.oidc;
    if (!session) return;
    const expiresAt = session.expiresAt ?? tokenExpiryMs(this.token);
    const soon = expiresAt !== null && expiresAt !== undefined && expiresAt - Date.now() < 30_000;
    if (!force && !soon) return;
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const endpoints = await discover(session.issuer);
        const tokens = await refreshTokens({
          tokenEndpoint: endpoints.token_endpoint,
          clientId: session.clientId,
          refreshToken: session.refreshToken,
        });
        this.token = tokens.access_token;
        session.refreshToken = tokens.refresh_token ?? session.refreshToken;
        session.expiresAt = tokens.expires_in
          ? Date.now() + tokens.expires_in * 1000
          : (tokenExpiryMs(tokens.access_token) ?? undefined);
        if (this.credentials.profile) {
          updateProfileTokens(this.credentials.profile, {
            token: tokens.access_token,
            refresh_token: session.refreshToken,
            expires_at: session.expiresAt,
          });
        }
      })().finally(() => {
        this.refreshing = null;
      });
    }
    await this.refreshing;
  }

  static fromEnv(profile?: string): ZinnApi {
    return new ZinnApi(resolveCredentials(profile));
  }

  /**
   * A client with NO credential, for the public endpoints (`security: []` in the spec), such as
   * `startDeployTrial`, which `zinn deploy` calls when nobody is signed in. It sends no
   * Authorization header at all.
   */
  static anonymous(): ZinnApi {
    return new ZinnApi({
      token: "",
      api: process.env["ZINNECTOR_API"] ?? DEFAULT_API,
      source: "env",
      profile: undefined,
    });
  }

  /** True for a sandbox (test-mode) key. Rendered so nobody deploys to the wrong world. */
  get isSandbox(): boolean {
    return this.token.startsWith("zdk_test_") || this.token.startsWith("zmcp_test_");
  }

  async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const method = opts.method ?? "GET";
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }

    await this.refreshIfNeeded();
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `zinnector/${VERSION} (+https://zinndigital.com/zinnector)`,
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.org) headers["X-Zinn-Org"] = opts.org;
    if (opts.idempotent) headers["Idempotency-Key"] = randomUUID();

    const maxAttempts = opts.noRetry ? 1 : 4;
    let lastRetryable: ApiError | undefined;
    let refreshedAfter401 = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const aborted = (err as Error).name === "AbortError";
        // A network failure is retryable; a caller that opted out still gets a
        // real error rather than a silent undefined.
        if (attempt < maxAttempts) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw new ZinnectorError({
          message: aborted ? "the request timed out" : "could not reach the Zinn Digital API",
          detail: aborted
            ? `No response from ${this.base} within ${(opts.timeoutMs ?? 30_000) / 1000}s.`
            : `${this.base} did not answer: ${(err as Error).message}`,
          remedy: `curl -sS ${this.base}/healthz`,
        });
      }
      clearTimeout(timer);

      const remaining = res.headers.get("RateLimit-Remaining");
      if (remaining !== null) {
        const n = Number(remaining);
        this.rateLimitRemaining = Number.isFinite(n) ? n : null;
      }

      if (res.status === 204) return undefined as T;

      const text = await res.text();
      const parsed = text ? safeJson(text) : undefined;

      if (res.ok) return parsed as T;

      // A person's access token lapsed between the pre-check and the call (or the engine's
      // clock disagrees with ours by a few seconds): refresh once and go again. Never for an
      // API key — a 401 there is a revoked or wrong key, and retrying would say otherwise.
      if (res.status === 401 && this.isPerson && !refreshedAfter401) {
        refreshedAfter401 = true;
        await this.refreshIfNeeded(true);
        attempt -= 1;
        continue;
      }

      const err = this.toApiError(res, parsed, text);

      // 429 and 5xx are worth another go; everything else is the caller's fault
      // and retrying just bills the same wrong answer again.
      // A used-up trial allowance does not reopen in seconds, so it is never retried.
      const retryable =
        (res.status === 429 && !isTrialLimit(err.code)) ||
        (res.status >= 500 && res.status !== 501);
      if (retryable && attempt < maxAttempts) {
        lastRetryable = err;
        const retryAfter = Number(res.headers.get("Retry-After"));
        await sleep(
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs(attempt),
        );
        continue;
      }
      throw err;
    }

    throw (
      lastRetryable ??
      new ZinnectorError({
        message: "the request could not be completed",
        detail:
          "Every attempt failed without producing an error to report, which should not happen.",
        remedy: "ZINNECTOR_DEBUG=1 zinnector whoami",
      })
    );
  }

  get<T>(path: string, query?: RequestOptions["query"]): Promise<T> {
    return this.request<T>(path, query ? { query } : {});
  }

  post<T>(path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...opts, method: "POST", body, idempotent: true });
  }

  put<T>(path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...opts, method: "PUT", body });
  }

  del<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>(path, { ...opts, method: "DELETE" });
  }

  /**
   * Turn an HTTP failure into something a person can act on.
   *
   * The engine's own message is preferred wherever it gave one — it knows why
   * it refused and we do not — and the remedy is chosen from the status, which
   * is the part a generic client CAN reason about.
   */
  private toApiError(res: Response, parsed: unknown, raw: string): ApiError {
    // ⛔ The engine's envelope is `{"error": {code, message, details,
    // request_id, failure}}` (spec `Error`). This read `detail`/`title`/`message` off the TOP
    // level, found none, and printed the raw JSON — so the one sentence the engine wrote for a
    // person arrived wrapped in braces, with the code and request id unparsed.
    const outer = (parsed ?? {}) as { error?: EngineError } & EngineError & {
        detail?: string;
        title?: string;
      };
    const body: EngineError & { detail?: string; title?: string } =
      outer.error && typeof outer.error === "object" ? outer.error : outer;
    const fieldProblems = (body.details ?? [])
      .map((d) => [d.field, d.message].filter(Boolean).join(": "))
      .filter(Boolean);
    const serverSaid =
      [body.detail ?? body.title ?? body.message, ...fieldProblems].filter(Boolean).join("\n") ||
      (raw ? raw.slice(0, 400) : "");
    const requestId =
      res.headers.get("X-Request-Id") ??
      res.headers.get("x-request-id") ??
      body.request_id ??
      undefined;
    // When an AI path classified the failure, say where to look — the vendor's
    // status page for an outage, its billing or keys page for a problem with the customer's key.
    const failure = body.failure;
    const failureLinks = failure
      ? [
          failure.status_url && `status page  ${failure.status_url}`,
          failure.billing_url && `billing      ${failure.billing_url}`,
          failure.keys_url && `API keys     ${failure.keys_url}`,
        ].filter(Boolean)
      : [];

    const remedyFor: Record<number, { message: string; remedy: string; detail?: string }> = {
      400: { message: "the API rejected that request", remedy: "zinnector --help" },
      401: this.isPerson
        ? {
            message: "your sign-in was not accepted",
            detail: "The session has ended or been revoked. Sign in again.",
            remedy: "zinnector login",
          }
        : {
            message: "your API key was not accepted",
            detail:
              "The key is missing, revoked or malformed. Keys look like `zdk_live_…` (or `zdk_test_…` for sandbox).",
            remedy: "zinnector login --api-key",
          },
      403: this.isPerson
        ? {
            message: "your account is not allowed to do that",
            detail:
              "A collaborator may act only on the sites shared with them, at the role they were given, and never on the organisation itself — its members, keys or billing. Ask the site's owner if you need more.",
            remedy: "zinnector whoami",
          }
        : {
            message: "your API key does not carry the permission for that",
            detail:
              "A key can never out-scope the person who created it. Re-create it with the scope this command needs, under Settings → API keys.",
            remedy: "zinnector whoami --scopes",
          },
      404: {
        message: "not found, or not in your scope",
        detail: this.isPerson
          ? "The platform answers 404 for a site that exists but has not been shared with you, so this reads the same as a wrong id. `zinnector sites` lists what you can reach."
          : "The platform answers 404 for a record that exists but belongs to another organisation, so this reads the same as a wrong id. Check the id against `zinnector sites`.",
        remedy: "zinnector sites",
      },
      409: { message: "that conflicts with the current state", remedy: "zinnector status" },
      422: { message: "the API could not accept those values", remedy: "zinnector --help" },
      429: {
        message: "you are being rate limited",
        detail: "The CLI already retried with backoff and the window is still closed.",
        remedy: "wait a minute, then re-run",
      },
      503: {
        message: "that provider is not configured or is unavailable",
        detail:
          "This is an upstream state, not a bad request — the same call can succeed on a retry.",
        remedy: `curl -sS ${this.base}/healthz`,
      },
    };

    let chosen = remedyFor[res.status] ?? {
      message: `the API answered ${res.status}`,
      remedy: `curl -sS ${this.base}/healthz`,
    };
    // A 404 the engine EXPLAINED ("No repository is connected to this site.") is not the
    // ambiguous not-found-or-not-yours case, and appending that caveat sent people to
    // `zinnector sites` for a site they could plainly see. Keep it only for a bare not-found.
    const engineMessage = body.message ?? body.detail ?? "";
    if (res.status === 404 && engineMessage && !GENERIC_NOT_FOUND.test(engineMessage)) {
      chosen = { message: "not found", remedy: "zinnector status" };
    }
    // The anonymous trial's limits (3 a day per network, a bound on live trials) are
    // not a rate-limit window, so "wait a minute" was wrong advice: a free account is the way on.
    if (res.status === 429 && isTrialLimit(body.code)) {
      chosen = {
        message: "the free trial limit is reached",
        // The launcher is `npx @zinn-digital/zinn` (d91c2434eca): under npx nothing stays on
        // PATH, so the remedy is the npx command itself, never a bare `zinnector`/`zinn`.
        // The engine's sentence (in the detail) carries the sign-up address.
        remedy: "npx @zinn-digital/zinn login   (sign up free, then run the deploy again)",
      };
    }

    // The engine reached Cloudflare and Cloudflare refused the CUSTOMER'S token. The bare 403
    // text blamed the Zinn key and advised a new one, which would have changed nothing.
    if (res.status === 403 && body.code === "CLOUDFLARE_AUTH") {
      chosen = {
        message: "Cloudflare refused the Cloudflare token",
        detail: "Your Zinn sign-in or API key is fine: nothing to change there.",
        remedy: "create a new token at https://dash.cloudflare.com/profile/api-tokens, then re-run",
      };
    }

    // Attaching a database to a name the app already uses: say both ways on, not `status`.
    if (res.status === 409 && body.code === "ENV_NAME_TAKEN") {
      chosen = {
        message: "the app already uses that name",
        remedy: "run it again with --as <OTHER_NAME>, or with --replace to replace the secret",
      };
    }

    return new ApiError({
      status: res.status,
      code: body.code,
      requestId,
      message: chosen.message,
      detail:
        [serverSaid, chosen.detail, failureLinks.join("\n")].filter(Boolean).join("\n\n") ||
        undefined,
      remedy: chosen.remedy,
    });
  }

  /** Print a warning when the key is close to its rate-limit window. */
  warnIfThrottled(): void {
    if (this.rateLimitRemaining !== null && this.rateLimitRemaining <= 5) {
      log.warn(
        `${this.rateLimitRemaining} requests left in this rate-limit window ${pc.dim("(RateLimit-Remaining)")}`,
      );
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The engine's anonymous-trial refusals (``TRIAL_LIMIT``, ``TRIALS_FULL``). */
function isTrialLimit(code: string | undefined): boolean {
  return code === "TRIAL_LIMIT" || code === "TRIALS_FULL";
}

function backoffMs(attempt: number): number {
  // 400ms, 800ms, 1600ms with jitter — enough to ride out a deploy-time blip
  // without turning one impatient user into a thundering herd.
  const base = 400 * 2 ** (attempt - 1);
  return base + Math.floor(Math.random() * 200);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
