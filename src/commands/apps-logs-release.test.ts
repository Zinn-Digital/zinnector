import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../program.js";

const APP = "01a00025-0000-7000-8000-000000000001";
const ORG = "01a00025-0000-7000-8000-0000000000aa";
const shop = { id: APP, name: "shop", status: "running", host: "shop.zinndeploy.app" };

let urls: string[] = [];
let pods: { pod: string; restarts: number; text: string }[] = [];

async function run(args: string[]): Promise<string> {
  let out = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out += String(s);
    return true;
  });
  try {
    await buildProgram().parseAsync(["node", "zinnector", "apps", "logs", "shop", ...args]);
  } finally {
    write.mockRestore();
  }
  return out;
}

describe("zinnector apps logs --release (ZDLOGS part 2)", () => {
  beforeEach(() => {
    urls = [];
    pods = [{ pod: "shop-1", restarts: 3, text: "KeyError: 'PORT'" }];
    vi.stubEnv("ZINNECTOR_TOKEN", "zdk_live_unit_test_key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        urls.push(u);
        const body = u.includes("/v1/api-keys/current")
          ? { org_id: ORG }
          : u.includes("/logs")
            ? { source: "kept", release: 4, part: "failed", pods }
            : { results: [shop], plans: [] };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks for that release and prints what it printed", async () => {
    const out = await run(["--release", "4", "--part", "failed"]);
    expect(out).toContain("KeyError: 'PORT'");
    const asked = new URL(urls.find((u) => u.includes("/logs")) ?? "");
    expect(asked.searchParams.get("release")).toBe("4");
    expect(asked.searchParams.get("part")).toBe("failed");
  });

  it("does not say the app is not running when nothing was kept", async () => {
    pods = [];
    const out = await run(["--release", "4"]);
    expect(out).not.toContain("no running pods");
  });

  it("refuses combinations that have no meaning", async () => {
    await expect(run(["--release", "4", "--follow"])).rejects.toThrow(/kept output/);
    await expect(run(["--part", "last"])).rejects.toThrow(/needs --release/);
    expect(urls.some((u) => u.includes("/logs"))).toBe(false);
  });

  it("sends a search and says how much of the output matched (ZDLOGS part 3)", async () => {
    await run(["--search", "cart 500", "--errors", "--since", "2h", "--until", "10m"]);
    const asked = new URL(urls.find((u) => u.includes("/logs"))!).searchParams;
    expect([asked.get("q"), asked.get("errors")]).toEqual(["cart 500", "true"]);
    expect([asked.get("since"), asked.get("until")]).toEqual(["2h", "10m"]);
  });

  it("refuses --since with --follow instead of ignoring it", async () => {
    await expect(run(["--follow", "--since", "2h"])).rejects.toThrow(/--since/);
  });
});
