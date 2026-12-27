import { describe, it, expect, vi, afterEach } from "vitest";
import { buildProgram } from "../program.js";
import { pickDatabase, DATABASES_URL, type ContainerApp, type ManagedDb } from "./apps.js";

const APP = "01a00023-0000-7000-8000-000000000023";
const ORG = "01a00022-0000-7000-8000-000000000022";

const shop: ContainerApp = {
  id: APP,
  name: "shop",
  slug: "shop-dc04af",
  status: "running",
  plan: "ctr_512m",
  host: "shop-dc04af.zinndeploy.app",
  custom_domains: [],
  preview: null,
};

const db = (label: string, over: Partial<ManagedDb> = {}): ManagedDb => ({
  id: `01a00025-0000-7000-8000-${label.padEnd(12, "0").slice(0, 12)}`,
  label,
  engine: "postgres",
  status: "available",
  ...over,
});

function stubApi(dbs: ManagedDb[], calls: { method: string; url: string; body?: string }[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push({ method: init?.method ?? "GET", url: u, body: init?.body as string | undefined });
      let body: unknown = { results: [shop], plans: [] };
      if (u.includes("/v1/api-keys/current")) body = { org_id: ORG };
      else if (u.endsWith("/v1/databases")) body = { databases: dbs };
      else if (u.endsWith(`/v1/containers/${APP}/databases`) && init?.method !== "POST") {
        body = { databases: [{ database_id: db("cache").id, label: "Cache" }] };
      } else if (init?.method === "DELETE") body = { app: shop, env_names: ["REDIS_URL"] };
      else if (init?.method === "POST") {
        const sent = JSON.parse(String(init.body)) as { env_name: string; database_id: string };
        body = { app: shop, ...sent, allowed_addresses: ["203.0.113.25"] };
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

async function run(args: string[]): Promise<string> {
  process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
  let out = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out += String(s);
    return true;
  });
  try {
    await buildProgram().parseAsync(["node", "zinnector", ...args]);
  } finally {
    write.mockRestore();
    delete process.env["ZINNECTOR_TOKEN"];
  }
  return out;
}

describe("zinnector apps db (Zinnector idea 4)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("picks the only PostgreSQL database when none is named", () => {
    const rows = [db("cache", { engine: "valkey" }), db("orders")];
    expect(pickDatabase(rows, undefined, "shop").label).toBe("orders");
  });

  it("picks by name (any case) or id, and lists the choices when the name is wrong", () => {
    const rows = [db("orders"), db("reports")];
    expect(pickDatabase(rows, "REPORTS", "shop").label).toBe("reports");
    expect(pickDatabase(rows, rows[0]!.id, "shop").label).toBe("orders");
    expect(() => pickDatabase(rows, "nope", "shop")).toThrow(/no managed database called nope/);
  });

  it("refuses to guess between two PostgreSQL databases", () => {
    expect(() => pickDatabase([db("orders"), db("reports")], undefined, "shop")).toThrow(
      /more than one PostgreSQL database/,
    );
  });

  it("with no database, says where to buy one", () => {
    try {
      pickDatabase([], undefined, "shop");
      throw new Error("did not refuse");
    } catch (e) {
      expect(String((e as { remedy?: string }).remedy)).toContain(DATABASES_URL);
    }
  });

  it("add posts the database and the secret name to the app; no password is sent", async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    stubApi([db("orders")], calls);
    const out = await run(["apps", "db", "add", "shop", "--as", "ORDERS_DB", "--json"]);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toContain(`/v1/containers/${APP}/databases`);
    expect(JSON.parse(String(post?.body))).toEqual({
      database_id: db("orders").id,
      env_name: "ORDERS_DB",
    });
    expect(JSON.parse(out).allowed_addresses).toEqual(["203.0.113.25"]);
  });

  it("add leaves the secret name to the API, which knows the engine", async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    stubApi([db("orders")], calls);
    await run(["apps", "db", "add", "shop", "orders", "--json"]);
    const post = calls.find((c) => c.method === "POST");
    expect(JSON.parse(String(post?.body))).toEqual({ database_id: db("orders").id });
  });

  it("add replaces a name in use only on an explicit --replace", async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    stubApi([db("orders")], calls);
    await run(["apps", "db", "add", "shop", "orders", "--replace", "--json"]);
    const post = calls.find((c) => c.method === "POST");
    expect(JSON.parse(String(post?.body))).toEqual({
      database_id: db("orders").id,
      replace_existing: true,
    });
  });

  it("add names both ways on when the app already uses the name", async () => {
    stubApi([db("orders")], []);
    const answer = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) =>
        init?.method === "POST"
          ? new Response(JSON.stringify({ error: { code: "ENV_NAME_TAKEN", message: "in use" } }), {
              status: 409,
              headers: { "content-type": "application/json" },
            })
          : answer(url, init),
      ),
    );
    await expect(run(["apps", "db", "add", "shop", "orders"])).rejects.toMatchObject({
      code: "ENV_NAME_TAKEN",
      remedy: expect.stringMatching(/--as .*--replace/),
    });
  });

  it("remove detaches by name, and refuses one that is not attached", async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    stubApi([], calls);
    const out = await run(["apps", "db", "remove", "shop", "cache", "--json"]);
    const del = calls.find((c) => c.method === "DELETE");
    expect(del?.url).toContain(`/v1/containers/${APP}/databases/${db("cache").id}`);
    expect(JSON.parse(out).env_names).toEqual(["REDIS_URL"]);
    calls.length = 0;
    await expect(run(["apps", "db", "remove", "shop", "orders"])).rejects.toThrow(
      /orders is not attached to shop/,
    );
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});
