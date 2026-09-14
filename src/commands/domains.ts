import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { ZinnectorError } from "../lib/errors.js";
import { listAll } from "../lib/resolve.js";
import { confirm, isInteractive } from "../lib/prompt.js";
import { data, heading, log, orDash, pc, table } from "../lib/ui.js";
import { statusChip } from "./sites.js";
import type { DnsRecord, DomainSummary } from "../lib/types.js";

/**
 * Domains, DNS and mail — the three the `/developers` page names together.
 *
 * DNS is the one place in this CLI that writes something a mistake in which
 * takes a site off the internet, so `dns add` prints the record it is about to
 * create and asks, and `dns rm` names the record rather than the id.
 */

/**
 * ⛔ W43-81 (D25911): the engine names a domain `fqdn`. This read `name ?? domain`, neither of
 * which the API sends, so `zinnector domains` printed a blank first column, `dns list
 * example.com` answered "no domain matching" for a domain listed one line above it, and every
 * DNS heading read "DNS — undefined". The older spellings stay as fall-backs only.
 */
export function domainName(d: DomainSummary): string {
  return d.fqdn ?? d.name ?? d.domain ?? "";
}

async function resolveDomain(api: ZinnApi, ref: string): Promise<DomainSummary> {
  const all = await listAll<DomainSummary>(api, "/v1/domains");
  const needle = ref
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  const hit = all.find((d) => d.id === ref || domainName(d).toLowerCase() === needle);
  if (hit) return hit;
  throw new ZinnectorError({
    message: `no domain matching “${ref}”`,
    detail:
      all.length === 0
        ? "This key can see no domains — the organisation may have none, or the key may lack `domains.view`."
        : `${all.length} domains are in scope.`,
    remedy: "zinnector domains",
  });
}

export function registerDomains(program: Command): void {
  program
    .command("domains")
    .description("list the domains this key can see")
    .option("--json", "machine-readable output")
    .action(async (opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const all = await listAll<DomainSummary>(api, "/v1/domains");
      if (opts.json) return data(JSON.stringify(all, null, 2));
      heading("Domains", `${all.length}`);
      if (all.length === 0) {
        log.plain("");
        log.warn(
          "no domains came back — that may mean none exist, or that the key lacks `domains.view`",
        );
        log.plain("");
        return;
      }
      table(
        all.map((d) => [
          pc.bold(domainName(d) || pc.dim("(unnamed)")),
          statusChip(d.status ?? ""),
          orDash(d.ownership_mode),
          d.auto_renew === undefined
            ? pc.dim("—")
            : d.auto_renew
              ? "auto-renew"
              : pc.yellow("no auto-renew"),
          orDash(d.expires_at),
        ]),
        { head: ["domain", "status", "ownership", "renewal", "expires"] },
      );
      log.plain("");
    });

  const dns = program.command("dns").description("read and change DNS records");

  dns
    .command("list", { isDefault: true })
    .argument("<domain>", "the domain, by name or id")
    .description("list a domain's DNS records")
    .option("--type <type>", "only records of this type")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { type?: string; json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const domain = await resolveDomain(api, ref);
      let records = await listAll<DnsRecord>(api, `/v1/domains/${domain.id}/dns/records`);
      if (opts.type) {
        records = records.filter((r) => r.type?.toUpperCase() === opts.type?.toUpperCase());
      }
      if (opts.json) return data(JSON.stringify(records, null, 2));

      heading(`DNS — ${domainName(domain)}`, `${records.length} records`);
      if (records.length === 0) {
        log.plain("");
        log.warn("no records came back");
        log.dim("  A zone with no records is unusual — check the domain is delegated to us.");
        log.plain("");
        return;
      }
      table(
        records.map((r) => [
          pc.bold(r.type),
          r.name,
          (r.value ?? r.content ?? "").slice(0, 60),
          r.ttl ? `ttl ${r.ttl}` : pc.dim("—"),
          r.priority === null || r.priority === undefined ? "" : `pri ${r.priority}`,
          r.proxied ? pc.cyan("proxied") : "",
        ]),
        { head: ["type", "name", "value", "ttl", "", ""] },
      );
      log.plain("");
    });

  dns
    .command("add")
    .argument("<domain>", "the domain, by name or id")
    .argument("<type>", "record type: A, AAAA, CNAME, MX, TXT, SRV, …")
    .argument("<name>", "the record name — @ for the domain itself, or a subdomain label")
    .argument("<value>", "what the record points at — an address, a hostname or text")
    .description("create a DNS record")
    .option("--ttl <seconds>", "time to live", "3600")
    .option("--priority <n>", "priority, for MX and SRV")
    .option("--proxied", "route through the CDN")
    .option("-y, --yes", "do not ask")
    .action(
      async (
        ref: string,
        type: string,
        name: string,
        value: string,
        opts: { ttl: string; priority?: string; proxied?: boolean; yes?: boolean },
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const domain = await resolveDomain(api, ref);

        const body: Record<string, unknown> = {
          type: type.toUpperCase(),
          name,
          value,
          ttl: Number(opts.ttl),
        };
        if (opts.priority !== undefined) body["priority"] = Number(opts.priority);
        if (opts.proxied) body["proxied"] = true;

        heading(`Add a DNS record to ${domainName(domain)}`);
        table([
          ["type", pc.bold(String(body["type"]))],
          ["name", name],
          ["value", value],
          ["ttl", String(body["ttl"])],
          ...(opts.priority !== undefined ? [["priority", String(opts.priority)]] : []),
          ...(opts.proxied ? [["proxied", "yes"]] : []),
        ]);
        log.plain("");

        if (!opts.yes && isInteractive()) {
          // DNS is the one thing here that can take a site off the internet, so
          // the record is shown as it will be written before anything happens.
          const go = await confirm("create it?", false);
          if (!go) return log.step("nothing was created");
        }

        const created = await api.post<DnsRecord>(`/v1/domains/${domain.id}/dns/records`, body);
        log.ok(`created ${created.type} ${created.name}`);
        log.dim(`  ${created.id}`);
        log.plain("");
      },
    );

  dns
    .command("rm")
    .argument("<domain>", "the domain, by name or id")
    .argument("<recordId>", "the record id, as zinnector dns list prints it")
    .description("delete a DNS record")
    .option("-y, --yes", "do not ask")
    .action(async (ref: string, recordId: string, opts: { yes?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const domain = await resolveDomain(api, ref);
      const records = await listAll<DnsRecord>(api, `/v1/domains/${domain.id}/dns/records`);
      const record = records.find((r) => r.id === recordId);
      if (!record) {
        throw new ZinnectorError({
          message: `no record ${recordId} on ${domainName(domain)}`,
          remedy: `zinnector dns list ${ref}`,
        });
      }
      // Name what is being deleted. A confirmation that only shows an id is a
      // confirmation nobody can actually check.
      log.plain("");
      log.warn(
        `about to delete  ${pc.bold(record.type)} ${record.name} → ${(record.value ?? record.content ?? "").slice(0, 50)}`,
      );
      log.plain("");
      if (!opts.yes && isInteractive()) {
        const go = await confirm("delete it?", false);
        if (!go) return log.step("nothing was deleted");
      }
      await api.del(`/v1/domains/${domain.id}/dns/records/${recordId}`);
      log.ok("deleted");
      log.plain("");
    });

  program
    .command("mail")
    .description("list mail services")
    .option("--json", "machine-readable output")
    .action(async (opts: { json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const services = await listAll<Record<string, unknown>>(api, "/v1/mail/services");
      if (opts.json) return data(JSON.stringify(services, null, 2));
      heading("Mail services", `${services.length}`);
      if (services.length === 0) {
        log.plain("");
        log.info("no mail services");
        log.plain("");
        return;
      }
      table(
        services.map((s) => [
          pc.bold(String(s["fqdn"] ?? "")),
          statusChip(String(s["status"] ?? "")),
          String(s["provider"] ?? ""),
          `${s["mailboxes_used"] ?? 0}/${s["mailbox_limit"] ?? "—"} mailboxes`,
          s["dns_applied_at"] ? pc.green("dns applied") : pc.yellow("dns not applied"),
        ]),
        { head: ["domain", "status", "provider", "mailboxes", "dns"] },
      );
      log.plain("");
    });
}
