import { describe, it, expect, vi, afterEach } from "vitest";
import { buildProgram } from "../program.js";
import { previewsOf, type ContainerApp } from "./apps.js";

const PARENT = "01a29386-26a7-707f-b8fd-75daae8f2c53";
const ORG = "01a214ed-58e4-7463-9f62-d8fe307aa9ed";

const app = (over: Partial<ContainerApp> = {}): ContainerApp => ({
  id: PARENT,
  name: "shop",
  slug: "shop-dc04af",
  status: "running",
  plan: "ctr_512m",
  host: "shop-dc04af.zinndeploy.app",
  custom_domains: [],
  pr_previews: true,
  preview: null,
  ...over,
});

const preview = (pr: number, over: Partial<ContainerApp> = {}): ContainerApp =>
  app({
    id: `01a29386-26a7-707f-b8fd-0000000000${String(pr).padStart(2, "0")}`,
    name: `shop pr${pr}`,
    slug: `shop-dc04af-pr${pr}`,
    host: `shop-dc04af-pr${pr}.zinndeploy.app`,
    preview: { of: PARENT, pr, repo: "acme/shop", sha: "abcdef1234" },
    ...over,
  });

function stubApi(rows: ContainerApp[], calls: { method: string; url: string; body?: string }[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push({ method: init?.method ?? "GET", url: u, body: init?.body as string | undefined });
      let body: unknown = { results: rows, plans: [] };
      if (u.includes("/v1/api-keys/current")) body = { org_id: ORG };
      else if (init?.method === "PATCH") body = { ...rows[0], ...JSON.parse(String(init.body)) };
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

describe("zinnector apps previews (Zinnector idea 3, ZDQ-06a)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lists only this app's live previews, newest pull request first", () => {
    const other = preview(9, { preview: { of: "someone-else", pr: 9 } });
    const gone = preview(3, { status: "deleting" });
    const rows = previewsOf(app(), [app(), preview(4), other, gone, preview(12)]);
    expect(rows.map((r) => r.preview?.pr)).toEqual([12, 4]);
  });

  it("prints the previews as JSON from one list call", async () => {
    const calls: { method: string; url: string }[] = [];
    stubApi([app(), preview(7)], calls);
    const out = await run(["apps", "previews", "shop", "--json"]);
    const rows = JSON.parse(out) as ContainerApp[];
    expect(rows.map((r) => r.slug)).toEqual(["shop-dc04af-pr7"]);
  });

  it.each([
    ["off", false],
    ["on", true],
  ])("previews %s sends pr_previews=%s to the app", async (verb, on) => {
    const calls: { method: string; url: string; body?: string }[] = [];
    stubApi([app()], calls);
    await run(["apps", "previews", verb, "shop"]);
    const sent = calls.find((c) => c.method === "PATCH");
    expect(sent?.url).toContain(`/v1/containers/${PARENT}`);
    expect(JSON.parse(sent?.body ?? "{}")).toEqual({ pr_previews: on });
  });
});
