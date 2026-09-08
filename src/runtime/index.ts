/**
 * The local runtime seam.
 *
 * CLAUDE.md §2.6 forbids calling a vendor from business logic, and this is the
 * customer-facing half of that rule: `zinnector dev` must not be "the
 * WordPress Playground command with our name on it". Two implementations exist
 * and both are real —
 *
 *   playground  WASM PHP inside Node. No Docker, no MAMP, ~12s to a running
 *               site. The default, because the friction it removes is the
 *               whole reason a developer picks this over DevKinsta.
 *   docker      php-fpm + MariaDB containers. Slower and needs a daemon, but
 *               it runs a NATIVE PHP, so it is the honest answer when what you
 *               need to test is an extension the WASM build does not carry.
 *
 * Everything above this seam speaks `Runtime`, so a third one (a native `php
 * -S`, a remote sandbox) is an added file rather than an edit to every command.
 */

export interface RuntimeAvailability {
  ok: boolean;
  /** Why not, in words a stranger can act on. */
  reason?: string;
  remedy?: string;
  /** True when `ensure()` can fix it without the user installing anything. */
  installable?: boolean;
}

export interface StartOptions {
  /** Project root, mounted into the runtime. */
  dir: string;
  port: number;
  php: string;
  wordpress: string;
  /** Auto-login as admin. Convenience, never used for anything remote. */
  login: boolean;
  /** Print the runtime's own logs. */
  verbose: boolean;
}

export interface RuntimeHandle {
  url: string;
  /**
   * How to get into wp-admin, in this runtime's terms.
   *
   * The two runtimes genuinely differ — Playground plants a session cookie so
   * the browser is already signed in, Docker installs the user and leaves you
   * to log in — and `dev` prints whichever is TRUE rather than one hopeful
   * sentence that is wrong half the time.
   */
  loginHint: string;
  /** Resolves when the runtime exits. */
  wait(): Promise<number>;
  stop(): Promise<void>;
}

/** What the runtime reports about ITSELF — the local half of pre-flight. */
export interface RuntimeProbe {
  php: string | null;
  extensions: string[];
  extensionsKnown: boolean;
  wordpress: string | null;
}

export interface Runtime {
  readonly name: "playground" | "docker";
  readonly label: string;
  /** Can it run right now, on this machine, as installed? */
  available(): Promise<RuntimeAvailability>;
  /**
   * Make it available if that is possible without the user doing anything.
   * `reset` discards an installed runtime first and starts from nothing.
   */
  ensure(opts: { yes: boolean; reset?: boolean }): Promise<void>;
  start(opts: StartOptions): Promise<RuntimeHandle>;
  /** Boot far enough to report versions, then stop. Used by `check`. */
  probe(opts: Omit<StartOptions, "login" | "verbose">): Promise<RuntimeProbe>;
}

export type RuntimeName = Runtime["name"];

export const RUNTIME_NAMES: RuntimeName[] = ["playground", "docker"];

export function isRuntimeName(v: string): v is RuntimeName {
  return (RUNTIME_NAMES as string[]).includes(v);
}
