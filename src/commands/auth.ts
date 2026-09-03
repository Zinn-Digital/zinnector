import type { Command } from "commander";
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
import { secret } from "../lib/prompt.js";
import { data, heading, log, pc, table, orDash } from "../lib/ui.js";
import type { Me } from "../lib/types.js";

export function registerAuth(program: Command): void {
  program
    .command("login")
    .description("sign in with a Zinn Digital API key")
    .option("--profile <name>", "store under a named profile", "default")
    .option("--api <url>", "API base URL", DEFAULT_API)
    .addHelpText(
      "after",
      `
Create a key in the dashboard under Settings ${pc.dim("→")} API keys, then run this.
The key is read from a prompt or from stdin — never from the command line, so it
cannot end up in your shell history or in a process listing.

  ${pc.dim("$")} zinnector login
  ${pc.dim("$")} echo "$ZINN_API_KEY" | zinnector login --profile ci
`,
    )
    .action(async (opts: { profile: string; api: string }) => {
      heading("Sign in to Zinn Digital", opts.api);
      log.plain("");
      log.dim("  Keys look like zdk_live_… (or zdk_test_… for sandbox).");
      log.dim("  Dashboard → Settings → API keys");
      log.plain("");

      const token = await secret("API key:");
      if (!/^z(dk|mcp)_(live|test)_/.test(token)) {
        log.warn("that does not look like a Zinn Digital API key — trying it anyway");
      }

      // ⛔ Verify BEFORE writing. Storing an unverified token means the failure
      // surfaces on some unrelated command later, and the user has no reason to
      // connect it back to this moment.
      const api = new ZinnApi({
        token,
        api: opts.api,
        source: "profile",
        profile: opts.profile,
      });
      const me = await api.get<Me>("/v1/me");

      saveProfile(opts.profile, {
        token,
        api: opts.api,
        org_id: me.org_id,
        label: me.email ?? me.name,
      });

      log.plain("");
      log.ok(
        `signed in as ${pc.bold(me.email ?? me.name ?? "your account")}` +
          (me.org_name ? pc.dim(`  ${me.org_name}`) : ""),
      );
      if (api.isSandbox) {
        log.warn("this is a SANDBOX key — nothing you do with it touches live sites");
      }
      log.dim(`  stored in ${CONFIG_PATH} (mode 600) as profile “${opts.profile}”`);
      log.plain("");
      log.step(`next: ${pc.cyan("zinnector sites")}`);
      log.plain("");
    });

  program
    .command("logout")
    .description("forget a stored API key")
    .option("--profile <name>", "which profile to forget", "default")
    .action((opts: { profile: string }) => {
      const removed = removeProfile(opts.profile);
      if (!removed) {
        throw new ZinnectorError({
          message: `no stored credential for profile “${opts.profile}”`,
          detail: `Known profiles: ${Object.keys(readConfig().profiles).join(", ") || "none"}.`,
          remedy: "zinnector login",
        });
      }
      log.ok(`signed out of profile “${opts.profile}”`);
      log.dim(
        "  The key still exists on the platform — revoke it in the dashboard if it is no longer needed.",
      );
    });

  program
    .command("whoami")
    .description("show who this CLI is authenticated as")
    .option("--profile <name>", "use a named profile")
    .option("--scopes", "list the permissions this key carries")
    .option("--json", "machine-readable output")
    .action(async (opts: { profile?: string; scopes?: boolean; json?: boolean }) => {
      const creds = resolveCredentials(opts.profile);
      const api = new ZinnApi(creds);

      // ⛔⛔ `/v1/me` REFUSES AN API KEY, AND AN API KEY IS THIS CLI'S ONLY CREDENTIAL.
      // `MeView` raises *"This endpoint requires a user session; API keys are org-scoped."*
      // by design — so `zinnector whoami`, whose one job is answering "who am I signed in
      // as", answered `403 FORBIDDEN` for **every customer who ever ran it**, and `--scopes`
      // was unreachable with it (W37-G, D17368, found by installing the published npm build
      // and running it rather than by reading anything).
      //
      // ⛔ The engine is not the defect and must not be "fixed": widening `/v1/me` to
      // machine credentials would make a per-org key answer questions about a person. What
      // was wrong is that this command asked the one endpoint its own credential cannot use.
      //
      // ⭐ `/v1/orgs` DOES answer an API key, and it answers the question actually being
      // asked: a key is org-scoped, so *which organisation* is what "who am I" means here.
      // The fall-back is on `status === 403` alone — a 401 is a bad or revoked key and must
      // keep reading as one, not be dressed up as a successful sign-in.
      let me: Me;
      try {
        me = await api.get<Me>("/v1/me");
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 403) throw error;
        const orgs = await api.get<{ data?: { id?: string; name?: string }[] }>("/v1/orgs");
        const rows = orgs.data ?? [];
        // ⛔ The FIRST org is not "the key's org" and pretending otherwise would print a
        // confident wrong name: `/v1/orgs` returns the whole subtree a reseller can see, and
        // its order is not a scoping statement. With more than one we say how many rather
        // than choose (§2.44 — the ambiguous value must not render as the reassuring one).
        me =
          rows.length === 1
            ? { org_id: rows[0]?.id, org_name: rows[0]?.name }
            : { org_name: `${rows.length} organisations in scope` };
      }

      if (opts.json) {
        data(
          JSON.stringify(
            { ...me, api: creds.api, sandbox: api.isSandbox, source: creds.source },
            null,
            2,
          ),
        );
        return;
      }

      heading("Signed in", creds.api);
      table([
        ["account", orDash(me.email ?? me.name)],
        ["organisation", orDash(me.org_name ?? me.org_id)],
        ["mode", api.isSandbox ? pc.yellow("sandbox (zdk_test_)") : pc.green("live")],
        [
          "credential",
          creds.source === "env"
            ? "ZINNECTOR_TOKEN environment variable"
            : `profile “${creds.profile}”`,
        ],
      ]);

      if (opts.scopes) {
        log.plain("");
        const perms = me.permissions ?? [];
        if (perms.length === 0) {
          // §2.44: an empty list here is ambiguous — it may mean "no scopes" or
          // "this endpoint does not report scopes". Say which we cannot tell.
          log.warn(
            "this key reported no permissions — that may mean it carries none, or that the API does not expose them here",
          );
        } else {
          log.dim(`  ${perms.length} permissions`);
          for (const p of perms.slice().sort()) log.plain(`  ${pc.dim("·")} ${p}`);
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
