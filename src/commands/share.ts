import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { ZinnectorError } from "../lib/errors.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import { listAll, resolveSite } from "../lib/resolve.js";
import { data, heading, log, orDash, pc, table } from "../lib/ui.js";
import { describeInvitation } from "./auth.js";
import type { Invitation, SiteCollaborator, SiteCollaboratorRole } from "../lib/types.js";

/**
 * Per-site developer access, from the terminal (docs/514).
 *
 * The OWNER's side — share one site with one person, see who holds it, take it back — and
 * the DEVELOPER's side — see and accept the invitations addressed to you. Every one of these
 * is an existing documented operation; the CLI adds nothing the API does not already do.
 *
 * ⛔ The narrowing is enforced by the engine, never here: a collaborator who runs `share`
 * on their own site is answered 404 by the platform, and this file does not pretend to be a
 * second copy of that rule.
 */

const ROLES: readonly SiteCollaboratorRole[] = ["viewer", "editor", "manager"];

function statusWord(row: SiteCollaborator): string {
  switch (row.status) {
    case "active":
      return pc.green("active");
    case "pending":
      return pc.yellow("invited — not yet accepted");
    case "expired":
      return pc.dim("expired");
    default:
      return pc.dim("revoked");
  }
}

export function registerShare(program: Command): void {
  program
    .command("share")
    .argument("<site>", "the site to share — an id, primary domain or name")
    .argument(
      "<email>",
      "who to give access to — they are emailed an invitation if they have no account yet",
    )
    .description("give one person access to ONE site — a developer, a designer, a client")
    .requiredOption("--role <role>", `what they may do: ${ROLES.join(", ")}`)
    .requiredOption("--reason <text>", "why they need it — kept with the grant for the audit trail")
    .option("--until <date>", "when access ends on its own (YYYY-MM-DD); omit for until-revoked")
    .option("--json", "machine-readable output")
    .addHelpText(
      "after",
      `
  ${pc.dim("$")} zinnector share client.example.com dev@studio.example --role editor --reason "Theme rebuild" --until 2026-12-31

They see this site and nothing else you host. If they have no account yet they are
emailed an invitation and the site is theirs the moment they accept — they then run
${pc.cyan("zinnector login")} on their own machine and ${pc.cyan("zinnector pull")} to start work.

  viewer   read the site, its metrics, logs and backups list
  editor   + deploy, cache, PHP version, plugins/themes, wp-admin
  manager  + restore a backup, SSL, CDN, imports — never delete, never billing
`,
    )
    .action(
      async (
        siteRef: string,
        email: string,
        opts: { role: string; reason: string; until?: string; json?: boolean },
      ) => {
        if (!ROLES.includes(opts.role as SiteCollaboratorRole)) {
          throw new ZinnectorError({
            message: `“${opts.role}” is not a role`,
            detail: `Roles: ${ROLES.join(", ")}.`,
            remedy: `zinnector share ${siteRef} ${email} --role editor --reason "…"`,
          });
        }
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const site = await resolveSite(api, siteRef);
        const expires = opts.until ? untilToInstant(opts.until) : null;

        const created = await api.post<SiteCollaborator>(`/v1/sites/${site.id}/collaborators`, {
          email: email.trim(),
          role: opts.role,
          reason: opts.reason.trim(),
          expires_at: expires,
        });

        if (opts.json) {
          data(JSON.stringify(created, null, 2));
          return;
        }
        heading(`Shared ${site.primary_domain || site.name}`, site.id);
        if (created.status === "pending") {
          log.ok(`invited ${pc.bold(created.email)} as ${created.role}`);
          log.dim("  They have no account yet, so an invitation has been emailed. Until they");
          log.dim(
            "  sign in and accept it they can see nothing; the moment they do, the site is theirs.",
          );
        } else {
          log.ok(`${pc.bold(created.email)} now has ${created.role} access`);
        }
        if (created.expires_at) log.dim(`  ends ${created.expires_at}`);
        log.plain("");
        log.step("what they do next, on their own machine:");
        log.plain(
          `    ${pc.cyan("npm i -g zinnector && zinnector login")}   ${pc.dim("# sign in as themselves")}`,
        );
        log.plain(
          `    ${pc.cyan(`zinnector clone ${site.primary_domain || site.id}`)}   ${pc.dim("# pull the files down")}`,
        );
        log.plain("");
      },
    );

  program
    .command("collaborators")
    .argument(
      "[site]",
      "a site id, primary domain or name — defaults to the site linked in zinnector.json",
    )
    .description("who has been given access to a site, and whether they have accepted")
    .option("--json", "machine-readable output")
    .action(async (siteRef: string | undefined, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, siteRef);
      const rows = await listAll<SiteCollaborator>(api, `/v1/sites/${site.id}/collaborators`);
      if (opts.json) {
        data(JSON.stringify(rows, null, 2));
        return;
      }
      heading(`Access to ${site.primary_domain || site.name}`, `${rows.length}`);
      if (rows.length === 0) {
        log.plain("");
        log.info("nobody outside your organisation has been given this site");
        log.dim(
          `  ${pc.cyan(`zinnector share ${site.primary_domain || site.id} dev@example.com --role editor --reason "…"`)}`,
        );
        log.plain("");
        return;
      }
      table(
        rows.map((r) => [
          pc.bold(r.email),
          r.role,
          statusWord(r),
          orDash(r.expires_at ? `until ${r.expires_at.slice(0, 10)}` : null),
          r.reason,
          pc.dim(r.id),
        ]),
        { head: ["who", "role", "status", "ends", "why", "grant"] },
      );
      log.plain("");
    });

  program
    .command("unshare")
    .argument("<site>", "the site to take access back on — an id, primary domain or name")
    .argument(
      "<who>",
      "the person to remove — their email address, or the grant id from zinnector collaborators",
    )
    .description("take a person's access to a site back — by email or grant id")
    .option("--yes", "do not ask")
    .action(async (siteRef: string, who: string, opts: { yes?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const site = await resolveSite(api, siteRef);
      const rows = await listAll<SiteCollaborator>(api, `/v1/sites/${site.id}/collaborators`);
      const needle = who.trim().toLowerCase();
      const matches = rows.filter(
        (r) =>
          (r.status === "active" || r.status === "pending") &&
          (r.id === who || r.email.toLowerCase() === needle),
      );
      if (matches.length === 0) {
        throw new ZinnectorError({
          message: `nobody matching “${who}” currently has access to ${site.primary_domain || site.name}`,
          detail:
            rows.length > 0
              ? "Current grants:\n" + rows.map((r) => `  ${r.email}  ${r.status}`).join("\n")
              : undefined,
          remedy: `zinnector collaborators ${site.primary_domain || site.id}`,
        });
      }
      for (const row of matches) {
        if (!opts.yes && isInteractive()) {
          const yes = await confirm(`remove ${pc.bold(row.email)}'s ${row.role} access?`, false);
          if (!yes) {
            log.step("left as it was");
            continue;
          }
        }
        await api.del(`/v1/sites/${site.id}/collaborators/${row.id}`);
        log.ok(
          row.status === "pending"
            ? `withdrew the invitation to ${pc.bold(row.email)}`
            : `${pc.bold(row.email)} no longer has access — effective on their next request`,
        );
      }
      log.plain("");
    });

  const invitations = program
    .command("invitations")
    .description("the invitations waiting for you, and accept one");

  invitations
    .command("list", { isDefault: true })
    .description("invitations addressed to the account you are signed in as")
    .option("--json", "machine-readable output")
    .action(async (opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const rows = await listAll<Invitation>(api, "/v1/members/invitations/mine");
      if (opts.json) {
        data(JSON.stringify(rows, null, 2));
        return;
      }
      heading("Invitations", `${rows.length}`);
      if (rows.length === 0) {
        log.plain("");
        // An API key has no inbox, so for a key this is always empty — say so rather than
        // reporting "none" as if a person had been checked.
        if (!api.isPerson)
          log.warn("you are signed in with an API key — invitations are addressed to people");
        else log.info("nothing waiting for you");
        log.plain("");
        return;
      }
      for (const inv of rows) log.plain(`  ${describeInvitation(inv)}`);
      log.plain("");
      log.step(`accept one: ${pc.cyan("zinnector invitations accept <id>")}`);
      log.plain("");
    });

  invitations
    .command("accept")
    .argument(
      "<id>",
      "the invitation id from zinnector invitations — a unique prefix of it is enough",
    )
    .description("accept an invitation — the site is yours the moment this returns")
    .action(async (id: string) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const rows = await listAll<Invitation>(api, "/v1/members/invitations/mine");
      const inv = rows.find((r) => r.id === id) ?? rows.find((r) => r.id.startsWith(id));
      if (!inv) {
        throw new ZinnectorError({
          message: `no pending invitation with id “${id}”`,
          remedy: "zinnector invitations",
        });
      }
      await api.post(`/v1/members/invitations/${inv.id}/accept`, {});
      log.ok(
        inv.site_grants.length > 0
          ? `you now have access to ${inv.site_grants.map((g) => pc.bold(g.primary_domain)).join(", ")}`
          : `you have joined ${pc.bold(inv.org_name || inv.org_id)}`,
      );
      if (inv.site_grants[0]) {
        log.plain("");
        log.step(`next: ${pc.cyan(`zinnector clone ${inv.site_grants[0].primary_domain}`)}`);
      }
      log.plain("");
    });
}

/** `YYYY-MM-DD` → the END of that day, local time, as an instant. */
export function untilToInstant(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ZinnectorError({
      message: `“${value}” is not a date`,
      detail: "Use YYYY-MM-DD. Access ends at the end of that day, in your local time.",
      remedy: "zinnector share <site> <email> --role editor --reason … --until 2026-12-31",
    });
  }
  const end = new Date(`${value}T23:59:59`);
  if (Number.isNaN(end.getTime())) {
    throw new ZinnectorError({
      message: `“${value}” is not a real date`,
      remedy: "--until 2026-12-31",
    });
  }
  return end.toISOString();
}
