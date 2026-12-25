import type { Command } from "commander";
import { fstatSync } from "node:fs";
import { ZinnApi } from "../lib/api.js";
import {
  DEFAULT_API,
  CONFIG_PATH,
  readConfig,
  saveProfile,
  removeProfile,
  resolveCredentials,
  configPermissionWarning,
} from "../lib/config.js";
import { ApiError, ZinnectorError } from "../lib/errors.js";
import {
  CLI_CLIENT_ID,
  DEFAULT_ISSUER,
  discover,
  openInBrowser,
  pkce,
  pollForToken,
  revokeRefreshToken,
  startDeviceFlow,
  tokenExpiryMs,
} from "../lib/oidc.js";
import { confirm, isInteractive, secret } from "../lib/prompt.js";
import { listAll, listAllSites } from "../lib/resolve.js";
import { data, heading, log, pc, spinner, table, orDash } from "../lib/ui.js";
import type { Invitation, Me, PrincipalResponse } from "../lib/types.js";

/** Read `GET /v1/me` (a person) into the flat shape the rest of the CLI renders. */
export function flattenMe(raw: PrincipalResponse): Me {
  return {
    id: raw.user?.id,
    email: raw.user?.email,
    name: raw.user?.name,
    locale: raw.user?.locale,
    memberships: raw.memberships ?? [],
  };
}

/**
 * Is there a key ON STDIN — as opposed to merely no terminal attached?
 *
 * ⛔⛔ **This was `!process.stdin.isTTY`, which is a different question that happens to give
 * the same answer in exactly one case** (found by walking `zinnector login` on
 * production). `echo "$KEY" | zinnector login` has no TTY and a key. A cron job, a CI step, an
 * `ssh host zinnector login`, and anything started with stdin on `/dev/null` have no TTY and no
 * key — and every one of them was sent down the API-key path and told *"no API key was
 * supplied"*, when the device flow is the mechanism that exists precisely because there is no
 * terminal: it prints a URL and a code and polls, and the person uses any device they like.
 *
 * ⭐ A pipe or a redirected file is somebody handing us bytes. A character device — a TTY, or
 * `/dev/null` — is not. That is the discriminator, and it is a pure function of the stat so a
 * test can drive both sides without a terminal (watch it fail on the real case).
 */
export function looksLikeAPipedKey(
  stdin: { isTTY?: boolean | undefined },
  stat: { isFIFO(): boolean; isFile(): boolean } | null,
): boolean {
  if (stdin.isTTY) return false;
  if (stat === null) return false;
  return stat.isFIFO() || stat.isFile();
}

function stdinHoldsAKey(): boolean {
  try {
    return looksLikeAPipedKey(process.stdin, fstatSync(0));
  } catch {
    // No stdin to stat at all — not a piped key, so the browser flow is the right default.
    return false;
  }
}

/** "Only the sites shared with me", as the engine defines it: every membership is the narrowing role. */
export function isCollaboratorOnly(memberships: readonly { role: string }[]): boolean {
  return memberships.length > 0 && memberships.every((m) => m.role === "site_collaborator");
}

/**
 * Who an API key is, for `whoami`. The key's own org (`/v1/api-keys/current`) wins: a
 * reseller key sees a whole subtree in `/v1/orgs`, and "29 organisations in scope" never
 * said which one the key belongs to. Without it, one listed org is unambiguous; more is a count.
 */
export function keyOrgSummary(
  ownOrgId: string | undefined,
  rows: readonly { id?: string; name?: string }[] | null,
): Me {
  if (ownOrgId) {
    const own = rows?.find((r) => r.id === ownOrgId);
    return { org_id: ownOrgId, org_name: own?.name ?? ownOrgId };
  }
  if (rows === null) return { org_name: "not listable with this key's scopes" };
  if (rows.length === 1) return { org_id: rows[0]?.id, org_name: rows[0]?.name };
  return { org_name: `${rows.length} organisations in scope` };
}

/**
 * What `login` prints and stores beside a key: its own organisation, as `whoami` shows it.
 * A bare count said "0 organisations" for a key that works but may not list them; when
 * neither can be read there is nothing to say.
 */
export function keySignInLabel(
  ownOrgId: string | undefined,
  rows: readonly { id?: string; name?: string }[] | null,
): string | undefined {
  if (!ownOrgId && !rows?.length) return undefined;
  return keyOrgSummary(ownOrgId, rows).org_name;
}

/** The organisation an API key belongs to; undefined when this key may not read that. */
export async function readKeyOrgId(api: ZinnApi): Promise<string | undefined> {
  return api
    .get<{ org_id?: string }>("/v1/api-keys/current")
    .then((k) => k.org_id)
    .catch((error: unknown) => {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        return undefined;
      }
      throw error;
    });
}

/**
 * The profile a subcommand was asked for.
 *
 * ⛔⛔ The ROOT program declares `--profile` too, and commander gives an option to the
 * root wherever it appears on the line — so `zinnector login --profile ci` set the ROOT's
 * value and `login` saw its own default, `"default"`. Measured on this machine: signing in a
 * second identity as `--profile devtool` silently OVERWROTE the existing default sign-in, and
 * `logout --profile x` removed `default`. Both spellings are honoured, the root's first.
 */
export function profileFrom(program: Command, own: string | undefined): string | undefined {
  return (program.opts()["profile"] as string | undefined) ?? own;
}

export function registerAuth(program: Command): void {
  program
    .command("login")
    .description("sign in — with your own account in the browser, or with an API key")
    .option("--profile <name>", "store under a named profile (default: default)")
    .option("--api <url>", "API base URL", DEFAULT_API)
    .option("--api-key", "paste a per-organisation API key instead of signing in as yourself")
    .option(
      "--issuer <url>",
      "the sign-in service",
      process.env["ZINNECTOR_ISSUER"] ?? DEFAULT_ISSUER,
    )
    .option("--no-browser", "print the sign-in link without trying to open a browser")
    .addHelpText(
      "after",
      `
Two ways in, and they mean different things:

  ${pc.bold("as yourself")}  ${pc.dim("(default in a terminal)")}
    A short code appears here and a page opens in your browser. Sign in there with
    your Zinn Digital account — the one a site owner shared a site with — and this
    CLI sees exactly the sites you were given, nothing else, with every action
    recorded under your name.

  ${pc.bold("with an API key")}  ${pc.dim("(--api-key, or a key piped in)")}
    A key belongs to a whole organisation and is never narrowed to one site. Right for
    CI and for scripting your own estate; wrong for a contractor.

  ${pc.dim("$")} zinnector login
  ${pc.dim("$")} zinnector login --api-key
  ${pc.dim("$")} echo "$ZINN_API_KEY" | zinnector login --profile ci
`,
    )
    .action(
      async (raw: {
        profile?: string;
        api: string;
        apiKey?: boolean;
        issuer: string;
        browser: boolean;
      }) => {
        const named = profileFrom(program, raw.profile);
        // A plain `zinnector login` is "sign me in for everyday use", so it becomes the current
        // profile; `login --profile ci` stores a named credential and leaves the session alone.
        const opts = { ...raw, profile: named ?? "default", makeCurrent: named === undefined };
        const useKey = Boolean(opts.apiKey) || stdinHoldsAKey();
        if (useKey) {
          await loginWithApiKey(opts);
          return;
        }
        await loginAsPerson(opts);
      },
    );

  program
    .command("logout")
    .description("forget a stored sign-in")
    .option("--profile <name>", "which profile to forget (default: default)")
    .action(async (raw: { profile?: string }) => {
      const name = profileFrom(program, raw.profile) ?? "default";
      const stored = readConfig().profiles[name];
      const removed = removeProfile(name);
      if (!removed || !stored) {
        throw new ZinnectorError({
          message: `no stored credential for profile “${name}”`,
          detail: `Known profiles: ${Object.keys(readConfig().profiles).join(", ") || "none"}.`,
          remedy: "zinnector login",
        });
      }
      log.ok(`signed out of profile “${name}”`);
      // ⛔ This told EVERY profile "an API key still exists on the platform — revoke
      // it", including a person signed in through the browser, who has no key to revoke. A
      // person's session is ended at the identity provider; a key's lives on the dashboard.
      if (stored.kind === "oidc" && stored.refresh_token && stored.issuer && stored.client_id) {
        const ended = await revokeRefreshToken({
          issuer: stored.issuer,
          clientId: stored.client_id,
          refreshToken: stored.refresh_token,
        });
        if (ended) log.dim("  the sign-in session was ended on the sign-in service as well");
        else
          log.warn(
            "the sign-in service did not confirm the session ended — it lapses on its own, or end it under your account's sessions",
          );
      } else {
        log.dim(
          "  The API key itself still exists on the platform — revoke it under Developer → API keys if it is no longer needed.",
        );
      }
    });

  program
    .command("whoami")
    .description("show who this CLI is signed in as, and what it can reach")
    .option("--profile <name>", "use a named profile")
    .option("--scopes", "list the permissions an API key carries")
    .option("--json", "machine-readable output")
    .action(async (raw: { profile?: string; scopes?: boolean; json?: boolean }) => {
      const opts = { ...raw, profile: profileFrom(program, raw.profile) };
      const creds = resolveCredentials(opts.profile);
      const api = new ZinnApi(creds);

      // ⛔⛔ `/v1/me` REFUSES AN API KEY — it answers for a PERSON. For a key the fall-back
      // is `/v1/orgs`, on `status === 403` alone: a 401 is a bad or revoked key and must keep
      // reading as one, not be dressed up as a successful sign-in.
      let me: Me;
      try {
        me = flattenMe(await api.get<PrincipalResponse>("/v1/me"));
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 403) throw error;
        // A key that may not list organisations (403) is still a working key; say what is
        // known — the org it was stored against at sign-in — rather than failing whoami.
        const rows = await listAll<{ id?: string; name?: string }>(api, "/v1/orgs").catch(
          (inner: unknown) => {
            if (inner instanceof ApiError && inner.status === 403) return null;
            throw inner;
          },
        );
        // ⛔ The FIRST org is not "the key's org": `/v1/orgs` returns the whole subtree a
        // reseller can see. The key's OWN org comes from `/v1/api-keys/current`; only when
        // that cannot be read do we say how many rather than choose.
        const ownOrgId = await readKeyOrgId(api);
        me = keyOrgSummary(ownOrgId, rows);
      }

      const collaborator = isCollaboratorOnly(me.memberships ?? []);
      const sites = collaborator ? await listAllSites(api) : [];
      // ⛔ This printed a person's memberships as a comma-joined run of bare
      // UUIDs with no role — eight of them on the verify account — so "who am I and what can I
      // reach" was answered with nothing a person could read. Names come from `/v1/orgs`, which
      // a collaborator cannot list; its refusal falls back to the ids rather than failing whoami.
      const orgNames = new Map<string, string>();
      if (api.isPerson && (me.memberships?.length ?? 0) > 0 && !collaborator) {
        const orgs = await listAll<{ id: string; name?: string }>(api, "/v1/orgs").catch(() => []);
        for (const o of orgs) if (o.name) orgNames.set(o.id, o.name);
      }
      // A key's scopes are readable only through `/v1/api-keys`, matched on the key's prefix.
      const keyScopes = opts.scopes && !api.isPerson ? await readKeyScopes(api) : undefined;

      if (opts.json) {
        data(
          JSON.stringify(
            {
              ...me,
              api: creds.api,
              sandbox: api.isSandbox,
              source: creds.source,
              kind: api.isPerson ? "person" : "api_key",
              collaborator_only: collaborator,
              shared_sites: collaborator
                ? sites.map((s) => ({ id: s.id, domain: s.primary_domain }))
                : undefined,
            },
            null,
            2,
          ),
        );
        return;
      }

      heading("Signed in", creds.api);
      table([
        ["account", orDash(me.email ?? me.name)],
        [
          "as",
          api.isPerson
            ? collaborator
              ? `a site collaborator ${pc.dim("(you see only the sites shared with you)")}`
              : "a person, signed in through the browser"
            : `an organisation API key ${pc.dim("(never narrowed to one site)")}`,
        ],
        [
          me.memberships && me.memberships.length > 1 ? "organisations" : "organisation",
          organisationCell(me, orgNames),
        ],
        ["mode", api.isSandbox ? pc.yellow("sandbox (zdk_test_)") : pc.green("live")],
        [
          "credential",
          creds.source === "env"
            ? "ZINNECTOR_TOKEN environment variable"
            : `profile “${creds.profile}”`,
        ],
      ]);

      if ((me.memberships?.length ?? 0) > 1 && !collaborator) {
        log.plain("");
        for (const m of me.memberships ?? [])
          log.plain(`  ${pc.dim("·")} ${organisationLine(m, orgNames)}`);
      }

      if (collaborator) {
        log.plain("");
        if (sites.length === 0) {
          // An empty list here is ambiguous only in one direction — nothing has
          // been shared, or every grant has lapsed. Both mean the same next step.
          log.warn("no sites are shared with you right now");
          log.dim(
            "  Ask the site's owner to share it, or accept a pending invitation: zinnector invitations",
          );
        } else {
          log.info(`${sites.length} site${sites.length === 1 ? "" : "s"} shared with you`);
          for (const s of sites)
            log.plain(`  ${pc.dim("·")} ${pc.bold(s.primary_domain || s.name)}  ${pc.dim(s.id)}`);
        }
      }

      if (opts.scopes) {
        log.plain("");
        // ⛔ This read `me.permissions`, a field nothing ever filled — `/v1/me`
        // has no such field and a key never reaches `/v1/me` — so `--scopes` printed "reported no
        // permissions" for every credential, including an owner's. A PERSON's access is their
        // role in each organisation; a KEY's is its scope list.
        if (api.isPerson) {
          log.dim(
            "  scopes belong to API keys — a signed-in person acts with their ROLE in each organisation (shown above).",
          );
        } else if (keyScopes === null) {
          log.warn("this key cannot read its own scopes");
          log.dim(
            "  Scopes are listed by GET /v1/api-keys, which needs `apikeys.manage`. The dashboard shows them under Settings → API keys.",
          );
        } else if (keyScopes === undefined) {
          log.warn("this key is not among the keys it can list, so its scopes cannot be shown");
        } else if (keyScopes.length > 0) {
          log.dim(`  ${keyScopes.length} scopes`);
          for (const p of keyScopes.slice().sort()) log.plain(`  ${pc.dim("·")} ${p}`);
        } else {
          log.warn("this key carries no scopes");
        }
      }

      const warning = configPermissionWarning();
      if (warning) {
        log.plain("");
        log.warn(warning);
      }
      log.plain("");
    });
}

/** One line per membership: the organisation's name, its id, and the role held there. */
function organisationLine(m: { org_id: string; role: string }, names: Map<string, string>): string {
  const name = names.get(m.org_id);
  return name ? `${name}  ${pc.dim(`${m.role} · ${m.org_id}`)}` : `${m.org_id}  ${pc.dim(m.role)}`;
}

function organisationCell(me: Me, names: Map<string, string>): string {
  const ms = me.memberships ?? [];
  if (ms.length === 1 && ms[0]) return organisationLine(ms[0], names);
  if (ms.length > 1) return `${ms.length} ${pc.dim("— listed below")}`;
  return orDash(me.org_name ?? me.org_id);
}

/**
 * The scopes of the key making this request, or `null` when the key may not list keys.
 * The secret is never sent anywhere new: the match is on the public prefix the engine returns.
 */
async function readKeyScopes(api: ZinnApi): Promise<string[] | null | undefined> {
  const token = api.credentials.token;
  try {
    const keys = await listAll<{ prefix?: string; scopes?: string[] }>(api, "/v1/api-keys");
    // A key is `zdk_<mode>_<prefix>_<secret>`; the engine's `prefix` is the third segment, not
    // the start of the string (measured: `zdk_live_<prefix>_…`).
    const mine = keys.find((k) => k.prefix && token.split("_")[2] === k.prefix);
    return mine ? (mine.scopes ?? []) : undefined;
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) return null;
    throw error;
  }
}

async function loginWithApiKey(opts: {
  profile: string;
  api: string;
  makeCurrent?: boolean;
}): Promise<void> {
  heading("Sign in to Zinn Digital with an API key", opts.api);
  log.plain("");
  log.dim("  Keys look like zdk_live_… (or zdk_test_… for sandbox).");
  log.dim("  Dashboard → Settings → API keys");
  log.plain("");

  const token = await secret("API key:");
  if (!/^z(dk|mcp)_(live|test)_/.test(token)) {
    log.warn("that does not look like a Zinn Digital API key — trying it anyway");
  }

  // ⛔ Verify BEFORE writing. Storing an unverified token means the failure surfaces on
  // some unrelated command later, with no reason to connect it back to this moment.
  const api = new ZinnApi({ token, api: opts.api, source: "profile", profile: opts.profile });
  // ⛔ A 403 here is a key that AUTHENTICATED and may not list organisations — a CI
  // key scoped to `sites.view` is exactly that, and was refused sign-in outright ("your API key
  // does not carry the permission"). Only a 401 says the key itself is wrong.
  const rows = await listAll<{ id?: string; name?: string }>(api, "/v1/orgs").catch(
    (error: unknown) => {
      if (error instanceof ApiError && error.status === 403) return null;
      throw error;
    },
  );
  const label = keySignInLabel(await readKeyOrgId(api), rows);

  saveProfile(
    opts.profile,
    {
      kind: "api_key",
      token,
      api: opts.api,
      org_id: rows?.length === 1 ? rows[0]?.id : undefined,
      label,
    },
    opts.makeCurrent ?? false,
  );

  log.plain("");
  log.ok(`signed in with an API key${label ? pc.dim(`  ${label}`) : ""}`);
  if (api.isSandbox) {
    log.warn("this is a SANDBOX key — nothing you do with it touches live sites");
  }
  log.dim(`  stored in ${CONFIG_PATH} (mode 600) as profile “${opts.profile}”`);
  if (readConfig().current !== opts.profile) {
    log.dim(`  not the current profile — use it with ${pc.cyan(`--profile ${opts.profile}`)}`);
  }
  log.plain("");
  log.step(`next: ${pc.cyan("zinnector sites")}`);
  log.plain("");
}

async function loginAsPerson(opts: {
  makeCurrent?: boolean;
  profile: string;
  api: string;
  issuer: string;
  browser: boolean;
}): Promise<void> {
  heading("Sign in to Zinn Digital", opts.issuer);
  const endpoints = await discover(opts.issuer);
  const { verifier, challenge } = pkce();
  const auth = await startDeviceFlow({ endpoints, clientId: CLI_CLIENT_ID, challenge });
  const link = auth.verification_uri_complete ?? auth.verification_uri;

  log.plain("");
  log.plain(`  Open  ${pc.cyan(pc.bold(link))}`);
  log.plain(`  and enter the code  ${pc.bold(auth.user_code)}  if it asks for one.`);
  log.plain("");
  log.dim("  Any device will do — this works over SSH too. The code is single-use and");
  log.dim(`  expires in ${Math.round(auth.expires_in / 60)} minutes.`);
  log.plain("");
  if (opts.browser && isInteractive()) openInBrowser(link);

  const spin = spinner("waiting for you to sign in");
  const tokens = await pollForToken({
    endpoints,
    clientId: CLI_CLIENT_ID,
    deviceCode: auth.device_code,
    verifier,
    intervalSeconds: auth.interval ?? 5,
    expiresInSeconds: auth.expires_in,
    onTick: (left) => spin.update(`waiting for you to sign in ${pc.dim(`(${left}s left)`)}`),
  }).catch((err: unknown) => {
    spin.fail("not signed in");
    throw err;
  });
  spin.succeed("signed in");

  const expiresAt = tokens.expires_in
    ? Date.now() + tokens.expires_in * 1000
    : (tokenExpiryMs(tokens.access_token) ?? undefined);
  const creds = {
    token: tokens.access_token,
    api: opts.api,
    source: "profile" as const,
    profile: opts.profile,
    oidc: tokens.refresh_token
      ? {
          issuer: opts.issuer,
          clientId: CLI_CLIENT_ID,
          refreshToken: tokens.refresh_token,
          expiresAt,
        }
      : undefined,
  };
  const api = new ZinnApi(creds);

  // ⛔ Verify against the ENGINE before writing anything: a token the identity provider
  // issued can still be one the API refuses (wrong audience, an account with no membership
  // anywhere yet). Storing it would move the failure to some unrelated command later.
  const me = flattenMe(await api.get<PrincipalResponse>("/v1/me"));

  saveProfile(
    opts.profile,
    {
      kind: "oidc",
      token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: expiresAt,
      issuer: opts.issuer,
      client_id: CLI_CLIENT_ID,
      api: opts.api,
      label: me.email ?? me.name,
    },
    opts.makeCurrent ?? false,
  );

  log.plain("");
  log.ok(`signed in as ${pc.bold(me.email ?? me.name ?? "your account")}`);
  log.dim(`  stored in ${CONFIG_PATH} (mode 600) as profile “${opts.profile}”`);
  if (readConfig().current !== opts.profile) {
    log.dim(`  not the current profile — use it with ${pc.cyan(`--profile ${opts.profile}`)}`);
  }
  if (!tokens.refresh_token) {
    log.warn(
      "no refresh token was issued — you will need to sign in again when this session lapses",
    );
  }

  // ⭐ The moment a developer most needs it: somebody shared a site with an address that
  // had no account, they have just created one and signed in, and the invitation is the
  // only thing between them and `zinnector pull`. Offered here, not hidden on a screen.
  await offerPendingInvitations(api, me);

  log.plain("");
  log.step(`next: ${pc.cyan("zinnector sites")}`);
  log.plain("");
}

/** Show the person's pending invitations and, interactively, accept them one by one. */
export async function offerPendingInvitations(api: ZinnApi, me: Me): Promise<number> {
  const invitations = await listAll<Invitation>(api, "/v1/members/invitations/mine").catch(
    () => [] as Invitation[],
  );
  if (invitations.length === 0) return 0;

  log.plain("");
  log.info(
    `${invitations.length} invitation${invitations.length === 1 ? "" : "s"} waiting for ${me.email ?? "you"}`,
  );
  let accepted = 0;
  for (const inv of invitations) {
    log.plain("");
    log.plain(`  ${describeInvitation(inv)}`);
    if (!isInteractive()) continue;
    const yes = await confirm("accept it?");
    if (!yes) continue;
    await api.post(`/v1/members/invitations/${inv.id}/accept`, {});
    accepted += 1;
    log.ok(
      inv.site_grants.length > 0
        ? `you now have access to ${inv.site_grants.map((g) => pc.bold(g.primary_domain)).join(", ")}`
        : `you have joined ${pc.bold(inv.org_name || inv.org_id)}`,
    );
  }
  if (!isInteractive() && invitations.length > 0) {
    log.dim(`  accept with: ${pc.cyan("zinnector invitations accept <id>")}`);
  }
  return accepted;
}

export function describeInvitation(inv: Invitation): string {
  const org = pc.bold(inv.org_name || inv.org_id);
  if (inv.site_grants.length === 1 && inv.site_grants[0]) {
    const g = inv.site_grants[0];
    return `${org} has shared ${pc.bold(g.primary_domain)} with you as ${g.role}  ${pc.dim(inv.id)}`;
  }
  if (inv.site_grants.length > 1) {
    return `${org} has shared ${inv.site_grants.length} sites with you: ${inv.site_grants
      .map((g) => `${g.primary_domain} (${g.role})`)
      .join(", ")}  ${pc.dim(inv.id)}`;
  }
  return `${org} has invited you to join them as ${inv.role}  ${pc.dim(inv.id)}`;
}
