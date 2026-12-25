// ── `zinn dev --db` — the live app's managed database, on this computer (ZDGROW-11) ────────────
//
// An attached database reaches the live app as a write-only secret, over a CA file that exists
// only in the container, through an allow-list this computer is not on. `--db` closes all three
// with the public API, and only when asked: it opens LIVE data to this machine.
//
// ⛔ The password goes into the child process's environment and nowhere else: never on disk,
// never printed, never on a command line. The allow-list rule is removed when the app stops.

import { mkdir, writeFile } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { dirname, join } from "node:path";

import type { ZinnApi } from "../lib/api.js";
import { ZinnectorError } from "../lib/errors.js";

/** Marks a rule as ours, so a run that was killed is tidied up by the next one. */
export const RULE_DESCRIPTION = "zinn dev (temporary, removed when it stops)";

/** Where the live container has the CA; `docker run` mounts the local copy at the same path. */
export const CONTAINER_CA = "/etc/zinn/managed-db/zinn-managed-db-ca.crt";

const TRACE_URL = "https://app.zinndigital.com/cdn-cgi/trace";

interface AllowedIp {
  id: string;
  cidr: string;
  description: string;
}

export interface DevDatabase {
  /** The connection string, with the CA at `caPath`. */
  dsn: (caPath: string) => string;
  caFile: string;
  addresses: string[];
  close: () => Promise<void>;
}

/** `dsn` with `sslrootcert` set, so `sslmode=verify-full` has something to verify against. */
export function withCa(dsn: string, caPath: string): string {
  return `${dsn}${dsn.includes("?") ? "&" : "?"}sslrootcert=${encodeURIComponent(caPath)}`;
}

/** The single-address form the allow-list stores (`/32` for IPv4, `/128` for IPv6). */
export function hostCidr(address: string): string {
  return `${address}/${address.includes(":") ? 128 : 32}`;
}

/** The `ip=` line of a Cloudflare trace body, or null. */
export function traceAddress(body: string): string | null {
  return /^ip=([0-9a-fA-F.:]+)$/m.exec(body)?.[1] ?? null;
}

/**
 * This computer's public addresses. The API host answers over IPv4 only while a database
 * publishes both families, so the second one is read from the dual-stack dashboard host.
 */
async function myAddresses(api: ZinnApi): Promise<string[]> {
  const mine = await api.get<{ address: string | null }>("/v1/databases/my-address");
  const other = await fetch(TRACE_URL, { signal: AbortSignal.timeout(5000) })
    .then(async (r) => (r.ok ? traceAddress(await r.text()) : null))
    .catch(() => null);
  return [...new Set([mine.address, other].filter((a): a is string => Boolean(a)))];
}

/** Whether the server answers a PostgreSQL SSLRequest: it does only once we are allowed in. */
function answers(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const end = (ok: boolean): void => {
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(4000, () => end(false));
    socket.on("error", () => end(false));
    socket.on("close", () => end(false));
    socket.on("connect", () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
    socket.on("data", (d) => end(d[0] === 0x53));
  });
}

/** Answers in a row before the database counts as open. */
const STREAK = 10;

/**
 * Wait until the database lets this computer in; false when it still refuses at the deadline.
 *
 * Two front ends serve every database and are replaced one after the other when the allow-list
 * changes, so ONE answer may come from the new one while the app's own connection reaches the old
 * one and is cut off. Open means ten answers in a row, on each address family this computer uses.
 */
export async function waitForDatabase(
  host: string,
  port: number,
  addresses: string[],
  deadlineMs = 120_000,
): Promise<boolean> {
  const until = Date.now() + deadlineMs;
  const families = new Set(addresses.map((a) => (a.includes(":") ? 6 : 4)));
  const all = await lookup(host, { all: true }).catch(() => []);
  const mine = all.filter((a) => families.has(a.family as 4 | 6));
  const targets = mine.length > 0 ? mine.map((a) => a.address) : [host];
  for (let streak = 0; streak < STREAK;) {
    const open = (await Promise.all(targets.map((t) => answers(t, port)))).every(Boolean);
    streak = open ? streak + 1 : 0;
    if (!open && Date.now() >= until) return false;
    if (streak < STREAK) await new Promise((r) => setTimeout(r, open ? 300 : 1000));
  }
  return true;
}

/** Open `db` to this computer and return what the app needs to connect. */
export async function openDatabase(
  api: ZinnApi,
  db: { id: string; label: string; engine: string },
  dir: string,
  wait: typeof waitForDatabase = waitForDatabase,
): Promise<DevDatabase> {
  if (db.engine !== "postgres") {
    throw new ZinnectorError({
      message: `zinn dev --db works with PostgreSQL; ${db.label} is not a PostgreSQL database`,
      remedy: "export its connection string from the database page, then run zinn dev without --db",
    });
  }
  const path = `/v1/databases/${db.id}`;
  const ca = await api.get<{ pem: string; verify_full_ready: boolean }>(`${path}/ca-certificate`);
  if (!ca.verify_full_ready) {
    throw new ZinnectorError({
      message: `${db.label} does not present a certificate this computer can verify yet`,
      remedy: "open a ticket from the database page and we will move it to the current certificate",
    });
  }
  const cred = await api.post<{ dsn: string; host: string; port: number }>(
    `${path}/credentials`,
    {},
  );

  const addresses = await myAddresses(api);
  if (addresses.length === 0) {
    throw new ZinnectorError({
      message:
        "this computer's public address could not be read, so the database stays closed to it",
      remedy: "add your address on the database page, then run zinn dev again",
    });
  }

  const caFile = join(dir, ".zinn", "managed-db-ca.crt");
  await mkdir(dirname(caFile), { recursive: true });
  await writeFile(caFile, ca.pem);

  const listed = await api.get<{ allowed_ips: AllowedIp[] }>(`${path}/allowed-ips`);
  const ours = new Set<string>();
  const close = async (): Promise<void> => {
    for (const id of ours) await api.del(`${path}/allowed-ips/${id}`);
    ours.clear();
  };
  try {
    for (const cidr of addresses.map(hostCidr)) {
      const have = listed.allowed_ips.find((r) => r.cidr === cidr);
      if (!have) {
        const made = await api.post<AllowedIp>(`${path}/allowed-ips`, {
          cidr,
          description: RULE_DESCRIPTION,
        });
        ours.add(made.id);
      } else if (have.description === RULE_DESCRIPTION) {
        ours.add(have.id);
      }
    }
    if (!(await wait(cred.host, cred.port, addresses))) {
      throw new ZinnectorError({
        message: `${db.label} did not accept a connection from ${addresses.join(", ")}`,
        remedy:
          "a VPN or proxy can change your address: add the right one on the database page and try again",
      });
    }
  } catch (e) {
    await close();
    throw e;
  }
  return { dsn: (caPath) => withCa(cred.dsn, caPath), caFile, addresses, close };
}
