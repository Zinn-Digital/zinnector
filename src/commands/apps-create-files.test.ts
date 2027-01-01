import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../program.js";

const APP = "01a00023-0000-7000-8000-000000000023";
const ORG = "01a00022-0000-7000-8000-000000000022";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env["ZINNECTOR_TOKEN"];
});

describe("apps create --store-files", () => {
  it("sends the choice only when it was made", async () => {
    const sent: { volume?: boolean }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (init?.method === "POST") sent.push(JSON.parse(init.body as string) as never);
        const body = String(url).includes("/v1/api-keys/current")
          ? { org_id: ORG }
          : { id: APP, name: "shop", slug: "shop-1", status: "created", plan: "ctr_free" };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (const flags of [[], ["--store-files"]]) {
      await buildProgram().parseAsync(["node", "zinnector", "apps", "create", "shop", ...flags]);
    }
    expect(sent.map((b) => b.volume)).toEqual([undefined, true]);
  });
});
