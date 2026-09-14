import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { ZinnectorError } from "./errors.js";

/**
 * Where the API key lives.
 *
 * ⛔ The token is NEVER accepted as a command-line argument. Falco ships
 * `proc_cmdline` and a shell keeps history, so a secret in argv is a secret in
 * two logs the user does not control — this is the specific mistake that leaked
 * a Vault root token on this estate (CLAUDE.md §7b). `zinnector login` reads it
 * from a prompt on a TTY or from stdin when piped, and it is written to a file
 * mode 0600.
 *
 * Precedence, highest first:
 *   1. ZINNECTOR_TOKEN          — CI and one-off shells
 *   2. the named profile in the config file
 *   3. the default profile
 */

export const CONFIG_DIR =
  process.env["ZINNECTOR_CONFIG_DIR"] ??
  join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "zinnector");

export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export const CACHE_DIR =
  process.env["ZINNECTOR_CACHE_DIR"] ??
  join(process.env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache"), "zinnector");

export const DEFAULT_API = "https://api.zinndigital.com";

export interface Profile {
  token: string;
  api?: string;
  org_id?: string;
  label?: string;
  /**
   * `api_key` — a per-org key pasted at `zinnector login --api-key` (the default when a
   * key is piped in). `oidc` — a PERSON, signed in through the browser: `token` is the
   * access token and the fields below refresh it. Absent means `api_key`, so profiles
   * written before this field existed keep working unchanged.
   */
  kind?: "api_key" | "oidc";
  refresh_token?: string;
  /** Epoch milliseconds at which `token` stops being accepted. */
  expires_at?: number;
  issuer?: string;
  client_id?: string;
}

export interface ConfigFile {
  version: 1;
  current: string;
  profiles: Record<string, Profile>;
}

const EMPTY: ConfigFile = { version: 1, current: "default", profiles: {} };

export function readConfig(): ConfigFile {
  try {
    const raw = readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<ConfigFile>;
    return {
      version: 1,
      current: parsed.current ?? "default",
      profiles: parsed.profiles ?? {},
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY };
    throw new ZinnectorError({
      message: "your zinnector config file could not be read",
      detail: `${CONFIG_PATH} exists but is not valid JSON. Nothing else uses this file, so deleting it is safe — you will just need to sign in again.`,
      remedy: `rm ${CONFIG_PATH} && zinnector login`,
    });
  }
}

export function writeConfig(cfg: ConfigFile): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  // mkdir/writeFile honour `mode` only on CREATION, so an existing file keeps
  // whatever permissions it had. Re-assert both every time, or a config written
  // once with a loose umask stays world-readable for ever.
  chmodSync(CONFIG_PATH, 0o600);
  chmodSync(dirname(CONFIG_PATH), 0o700);
}

export function saveProfile(name: string, profile: Profile, makeCurrent = false): void {
  const cfg = readConfig();
  // ⛔ W43-81: signing a SECOND identity in (`login --profile ci`) used to make it current, so
  // the next plain `zinnector sites` silently ran as that identity. It becomes current only when
  // the caller asked for the everyday sign-in (`makeCurrent`), when there is no usable current
  // profile, or when it IS the current one being replaced.
  if (makeCurrent || !cfg.profiles[cfg.current] || cfg.current === name) cfg.current = name;
  cfg.profiles[name] = profile;
  writeConfig(cfg);
}

export function removeProfile(name: string): boolean {
  const cfg = readConfig();
  if (!cfg.profiles[name]) return false;
  delete cfg.profiles[name];
  if (cfg.current === name) cfg.current = Object.keys(cfg.profiles)[0] ?? "default";
  writeConfig(cfg);
  return true;
}

export interface OidcSession {
  issuer: string;
  clientId: string;
  refreshToken: string;
  expiresAt: number | undefined;
}

export interface Credentials {
  token: string;
  api: string;
  source: "env" | "profile";
  profile: string | undefined;
  /** Present for a person signed in through the browser; the client refreshes with it. */
  oidc?: OidcSession | undefined;
}

/**
 * Resolve the credential to use, or explain precisely how to get one.
 *
 * Note the two different "no credential" cases produce two different remedies:
 * a machine with no config at all is told to sign in, and a machine that named
 * a profile which does not exist is told which profiles it DOES have. A single
 * generic "not authenticated" would send the second user to re-run a login that
 * already worked.
 */
export function resolveCredentials(profileName?: string): Credentials {
  const envToken = process.env["ZINNECTOR_TOKEN"];
  if (envToken) {
    return {
      token: envToken,
      api: process.env["ZINNECTOR_API"] ?? DEFAULT_API,
      source: "env",
      profile: undefined,
    };
  }

  const cfg = readConfig();
  const name = profileName ?? cfg.current;
  const profile = cfg.profiles[name];

  if (!profile) {
    const known = Object.keys(cfg.profiles);
    if (profileName && known.length > 0) {
      throw new ZinnectorError({
        message: `no such profile: ${profileName}`,
        detail: `This machine knows: ${known.join(", ")}.`,
        remedy: `zinnector login --profile ${profileName}`,
      });
    }
    throw new ZinnectorError({
      message: "you are not signed in",
      // ⛔⛔ THIS SENTENCE USED TO ASSERT THAT AN API KEY IS *THE* MECHANISM (D22515), and it
      // was worst for the one person this CLI's per-site features exist for. An invited
      // collaborator has **no organisation** and cannot create an org API key, so it sent them
      // to a dashboard page they cannot use — while `loginAsPerson`, a full device flow built
      // for exactly that person, sat one line below as a bare `zinnector login`. `login`'s own
      // description has always put the browser first; this inverted it.
      //
      // ⭐ It is a §2.24 docstring one layer further out: written from the author's intent and
      // read by somebody with no source tree. It misled the lane that wrote the per-site
      // access feature, WITH the source open — which is the strongest evidence available that
      // it would mislead a customer. Order is the whole fix: the thing most readers need is
      // first, and the key is named as the exception it is.
      detail:
        "Sign in with your own account and Zinnector opens a browser for you — it works over SSH too, and it is what to use if a site has been shared with you. A per-organisation API key is the other way in, for CI and shared machines; it is read from a prompt or stdin, never from the command line.",
      remedy: "zinnector login",
    });
  }

  return {
    token: profile.token,
    api: process.env["ZINNECTOR_API"] ?? profile.api ?? DEFAULT_API,
    source: "profile",
    profile: name,
    oidc:
      profile.kind === "oidc" && profile.refresh_token && profile.issuer
        ? {
            issuer: profile.issuer,
            clientId: profile.client_id ?? "cli",
            refreshToken: profile.refresh_token,
            expiresAt: profile.expires_at,
          }
        : undefined,
  };
}

/** Write refreshed tokens back onto a profile, keeping everything else it holds. */
export function updateProfileTokens(
  name: string,
  tokens: { token: string; refresh_token?: string | undefined; expires_at?: number | undefined },
): void {
  const cfg = readConfig();
  const existing = cfg.profiles[name];
  if (!existing) return;
  cfg.profiles[name] = {
    ...existing,
    token: tokens.token,
    refresh_token: tokens.refresh_token ?? existing.refresh_token,
    expires_at: tokens.expires_at ?? existing.expires_at,
  };
  writeConfig(cfg);
}

/** True when a credential is available without prompting. */
export function hasCredentials(profileName?: string): boolean {
  try {
    resolveCredentials(profileName);
    return true;
  } catch {
    return false;
  }
}

/**
 * Warn when the config file is readable by anyone else.
 *
 * Reported rather than repaired: silently chmod-ing a file the user may have
 * deliberately shared would be a surprise, and a warning they can act on is the
 * honest half.
 */
export function configPermissionWarning(): string | null {
  try {
    const st = statSync(CONFIG_PATH);
    if (process.platform === "win32") return null;
    const mode = st.mode & 0o777;
    if (mode & 0o077) {
      return `${CONFIG_PATH} is mode ${mode.toString(8)} — it holds an API key and should be 600`;
    }
  } catch {
    /* absent is fine */
  }
  return null;
}
