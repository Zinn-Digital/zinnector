import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { ZinnectorError } from "../lib/errors.js";
import { listAll } from "../lib/resolve.js";
import { data, heading, log, orDash, pc, table } from "../lib/ui.js";
import { statusChip } from "./sites.js";

/**
 * Servers and mailboxes — the two resources of the platform the CLI could not list (P4-171).
 * Both are read-only here: ordering a server spends money and creating a mailbox returns a
 * password once, so those stay behind `zinnector api orderComputeServer|createMailbox`.
 */

export interface ServerRow {
  id: string;
  name?: string;
  status?: string;
  power_state?: string;
  plan_code?: string;
  zone?: string;
  provider?: string;
  renews_at?: string | null;
}

export interface MailServiceRow {
  id: string;
  fqdn?: string;
}

export interface MailboxRow {
  id: string;
  address: string;
  quota_mb?: number;
  used_mb?: number;
  percent_used?: number;
  status?: string;
}

/** The mail service whose domain is `fqdn`, or a ZinnectorError naming what exists. */
export function pickMailService(services: MailServiceRow[], fqdn: string): MailServiceRow {
  const want = fqdn.trim().toLowerCase();
  const hit = services.find((s) => (s.fqdn ?? "").toLowerCase() === want);
  if (!hit) {
    const have =
      services
        .map((s) => s.fqdn)
        .filter(Boolean)
        .join(", ") || "none";
    throw new ZinnectorError({
      message: `no mail service for ${fqdn}`,
      detail: `The mail services on this account are: ${have}.`,
      remedy: "zinnector mail",
    });
  }
  return hit;
}

export function registerEstate(program: Command): void {
  const sites = program.commands.find((c) => c.name() === "sites");
  const mail = program.commands.find((c) => c.name() === "mail");
  if (!sites || !mail)
    throw new Error("registerEstate must run after registerSites and registerDomains");

  sites
    .command("servers")
    .description("list the cloud servers this key can see")
    .option("--json", "machine-readable output")
    .action(async (opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const servers = await listAll<ServerRow>(api, "/v1/compute/servers");
      if (opts.json) return data(JSON.stringify(servers, null, 2));
      heading("Servers", `${servers.length}`);
      if (servers.length === 0) {
        log.plain("");
        log.warn("no servers came back");
        log.dim("  That may mean this organisation has none, or that the key lacks `sites.view`.");
        log.plain("");
        return;
      }
      table(
        servers.map((s) => [
          pc.bold(orDash(s.name)),
          statusChip(s.status ?? ""),
          orDash(s.power_state),
          orDash(s.plan_code),
          orDash(s.zone),
        ]),
        { head: ["server", "status", "power", "plan", "zone"] },
      );
      log.plain("");
    });

  mail
    .command("boxes")
    .description("list the mailboxes on a domain")
    .argument("<domain>", "the domain, e.g. example.com")
    .option("--json", "machine-readable output")
    .action(async (domain: string, opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const services = await listAll<MailServiceRow>(api, "/v1/mail/services");
      const svc = pickMailService(services, domain);
      const serviceId = encodeURIComponent(svc.id);
      const boxes = await listAll<MailboxRow>(api, `/v1/mail/services/${serviceId}/mailboxes`);
      if (opts.json) return data(JSON.stringify(boxes, null, 2));
      heading(`Mailboxes — ${domain}`, `${boxes.length}`);
      if (boxes.length === 0) {
        log.plain("");
        log.info("no mailboxes on this domain");
        log.plain("");
        return;
      }
      table(
        boxes.map((b) => [
          pc.bold(b.address),
          statusChip(b.status ?? ""),
          `${b.used_mb ?? 0}/${b.quota_mb ? b.quota_mb : "—"} MB`,
        ]),
        { head: ["address", "status", "used"] },
      );
      log.plain("");
    });
}
