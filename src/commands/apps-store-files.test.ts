import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../program.js";

vi.mock("../lib/api.js", async (actual) => ({
  ...(await actual<typeof import("../lib/api.js")>()),
  sleep: async () => {},
}));

const APP = "01a00023-0000-7000-8000-000000000023";
const ORG = "01a00022-0000-7000-8000-000000000022";

type Copy = { kind: string; status: string; error?: string };

/** An engine whose copy goes through `copies`, one look each; the disk is there after the last. */
function stubApi(copies: Copy[], hasDisk = false, open = true) {
  const patches: unknown[] = [];
  let asked = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const row = {
        id: APP,
        name: "shop",
        slug: "shop-1",
        status: "running",
        plan: "ctr_512m",
        disk_open: open,
        volume: hasDisk || (asked && copies.length === 0),
      };
      let body: unknown = { results: [row], plans: [] };
      if (u.includes("/v1/api-keys/current")) body = { org_id: ORG };
      else if (u.endsWith("/backups")) body = { results: [copies.shift()] };
      else if (init?.method === "PATCH") {
        patches.push(JSON.parse(init.body as string));
        asked = true;
        body = row;
      } else if (u.includes(`/v1/containers/${APP}`)) body = row;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return patches;
}

async function run(args: string[]): Promise<void> {
  process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await buildProgram().parseAsync(["node", "zinnector", "apps", "store-files", "shop", ...args]);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env["ZINNECTOR_TOKEN"];
});

describe("apps store-files", () => {
  it("says that it is not open yet, and changes nothing", async () => {
    const patches = stubApi([], false, false);
    await expect(run(["--yes"])).rejects.toThrow("not open yet");
    expect(patches).toEqual([]);
  });

  it("asks for the disk alone and waits until the app has it", async () => {
    const copies = [
      { kind: "before_disk", status: "pending" },
      { kind: "before_disk", status: "running" },
    ];
    const patches = stubApi(copies);
    await run(["--yes"]);
    expect(patches).toEqual([{ volume: true }]);
    expect(copies).toHaveLength(0);
  });

  it("ends with the engine's reason when the copy failed", async () => {
    const error = "The app kept writing to /data during the copy.";
    stubApi([{ kind: "before_disk", status: "failed", error }]);
    await expect(run(["--yes"])).rejects.toMatchObject({ detail: error });
  });

  it("changes nothing without a yes when nobody is there, and says what happens", async () => {
    const patches = stubApi([]);
    await expect(run([])).rejects.toMatchObject({
      message: expect.stringMatching(/needs --yes/),
      detail: expect.stringMatching(/maintenance page.*files outside \/data.*cannot remove/),
    });
    expect(patches).toHaveLength(0);
  });

  it("asks for nothing when the app has its disk", async () => {
    const patches = stubApi([], true);
    await run([]);
    expect(patches).toHaveLength(0);
  });
});
