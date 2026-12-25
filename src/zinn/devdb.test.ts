// `zinn dev --db`: the live database, opened to this computer for as long as the app runs.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";

import type { ZinnApi } from "../lib/api.js";
import {
  hostCidr,
  openDatabase,
  RULE_DESCRIPTION,
  traceAddress,
  waitForDatabase,
  withCa,
} from "./devdb.js";

const PASSWORD = "s3cret-pw";
const DSN = `postgresql://app:${PASSWORD}@db.example:5432/main?sslmode=verify-full`;
const DB = { id: "db1", label: "orders", engine: "postgres" };

interface Rule {
  id: string;
  cidr: string;
  description: string;
}

function fakeApi(rules: Rule[], over: { ready?: boolean; address?: string | null } = {}) {
  const calls: string[] = [];
  const api = {
    get: async (path: string) => {
      calls.push(`GET ${path}`);
      if (path.endsWith("/my-address"))
        return { address: over.address === undefined ? "203.0.113.7" : over.address };
      if (path.endsWith("/ca-certificate"))
        return { pem: "PEM", verify_full_ready: over.ready ?? true };
      return { allowed_ips: [...rules] };
    },
    post: async (path: string, body: { cidr?: string; description?: string }) => {
      calls.push(`POST ${path}`);
      if (path.endsWith("/credentials")) return { dsn: DSN, host: "db.example", port: 5432 };
      const rule = { id: `r${rules.length + 1}`, cidr: body.cidr!, description: body.description! };
      rules.push(rule);
      return rule;
    },
    del: async (path: string) => {
      calls.push(`DELETE ${path}`);
      const id = path.split("/").pop();
      rules.splice(
        rules.findIndex((r) => r.id === id),
        1,
      );
    },
  };
  return { api: api as unknown as ZinnApi, calls };
}

const trace = (body: string | null) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (body === null) throw new Error("offline");
      return new Response(body);
    }),
  );
const dir = () => mkdtempSync(join(tmpdir(), "zinn-devdb-"));
const yes = async () => true;

afterEach(() => vi.unstubAllGlobals());

describe("zinn dev --db", () => {
  it("opens the database to both address families and closes it again", async () => {
    trace("h=app\nip=2001:db8::7\nts=1\n");
    const rules: Rule[] = [];
    const { api } = fakeApi(rules);
    const db = await openDatabase(api, DB, dir(), yes);
    expect(rules.map((r) => [r.cidr, r.description])).toEqual([
      ["203.0.113.7/32", RULE_DESCRIPTION],
      ["2001:db8::7/128", RULE_DESCRIPTION],
    ]);
    await db.close();
    expect(rules).toEqual([]);
  });

  it("leaves the customer's own rule alone and removes one a killed run left behind", async () => {
    trace("ip=203.0.113.8\n");
    const own = { id: "own", cidr: "203.0.113.7/32", description: "office" };
    const rules: Rule[] = [
      own,
      { id: "left", cidr: "203.0.113.8/32", description: RULE_DESCRIPTION },
    ];
    const { api, calls } = fakeApi(rules);
    const db = await openDatabase(api, DB, dir(), yes);
    expect(calls.filter((c) => c === "POST /v1/databases/db1/allowed-ips")).toEqual([]);
    await db.close();
    expect(rules).toEqual([own]);
  });

  it("writes the CA to disk and never the password", async () => {
    trace(null);
    const d = dir();
    const db = await openDatabase(fakeApi([]).api, DB, d, yes);
    expect(readFileSync(db.caFile, "utf8")).toBe("PEM");
    const onDisk = readdirSync(join(d, ".zinn")).map((f) =>
      readFileSync(join(d, ".zinn", f), "utf8"),
    );
    expect(onDisk.join()).not.toContain(PASSWORD);
    expect(db.dsn("/a b/ca.crt")).toBe(`${DSN}&sslrootcert=%2Fa%20b%2Fca.crt`);
  });

  it("removes its rule when the database still refuses this computer", async () => {
    trace(null);
    const rules: Rule[] = [];
    await expect(openDatabase(fakeApi(rules).api, DB, dir(), async () => false)).rejects.toThrow(
      "did not accept a connection from 203.0.113.7",
    );
    expect(rules).toEqual([]);
  });

  it("refuses before reading the password when it cannot finish the job", async () => {
    trace(null);
    const notReady = fakeApi([], { ready: false });
    await expect(openDatabase(notReady.api, DB, dir(), yes)).rejects.toThrow("certificate");
    const mysql = fakeApi([]);
    await expect(openDatabase(mysql.api, { ...DB, engine: "mysql" }, dir(), yes)).rejects.toThrow(
      "PostgreSQL",
    );
    for (const c of [...notReady.calls, ...mysql.calls]) expect(c).not.toContain("credentials");
    await expect(openDatabase(fakeApi([], { address: null }).api, DB, dir(), yes)).rejects.toThrow(
      "public address",
    );
  });

  it("waits until no front end refuses this computer any more", async () => {
    // Every second connection reaches the front end that is still on the old allow-list.
    let n = 0;
    const seen: boolean[] = [];
    const server = createServer((s) => {
      const refused = n < 8 && n % 2 === 1;
      n += 1;
      seen.push(!refused);
      s.on("error", () => undefined);
      if (refused) s.destroy();
      else s.once("data", () => s.write("S"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    expect(await waitForDatabase("127.0.0.1", port, ["203.0.113.7"])).toBe(true);
    expect(seen.lastIndexOf(false)).toBe(7); // it saw the last refusal and went past it
    expect(seen.length - 8).toBeGreaterThanOrEqual(9);
    server.close();
    expect(await waitForDatabase("127.0.0.1", port, ["203.0.113.7"], 0)).toBe(false);
  }, 30_000);

  it("reads and shapes addresses", () => {
    expect(traceAddress("fl=1\nip=198.51.100.4\n")).toBe("198.51.100.4");
    expect(traceAddress("nothing")).toBeNull();
    expect(hostCidr("2001:db8::1")).toBe("2001:db8::1/128");
    expect(withCa("postgresql://h/db", "/ca")).toBe("postgresql://h/db?sslrootcert=%2Fca");
  });
});
