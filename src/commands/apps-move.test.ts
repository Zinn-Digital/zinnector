import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../program.js";

const APP = "01a00023-0000-7000-8000-000000000023";
const ORG = "01a00022-0000-7000-8000-000000000022";
const PLACES = [
  { code: "nbg", city: "Nuremberg", country: "DE" },
  { code: "sin", city: "Singapore", country: "SG" },
];

let needed: string[];
let after: string;
let refusal: { message: string } | null;
let posts: { path: string; body: Record<string, unknown> }[];

beforeEach(() => {
  needed = [];
  after = "done";
  refusal = null;
  posts = [];
  let moved = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(init.body as string) as never });
        moved = path.endsWith("/move");
      }
      const app = { id: APP, org_id: ORG, name: "shop", slug: "shop-1", status: "running" };
      let body: unknown = app;
      if (path.endsWith("/api-keys/current")) body = { org_id: ORG };
      else if (path.endsWith("/move"))
        body = {
          location: moved ? "sin" : "nbg",
          secrets_needed: needed,
          next_allowed_at: null,
          places: [{ location: "sin", refusal }],
          move: moved ? { id: "m", to_location: "sin", status: after } : null,
        };
      else if (path.endsWith("/containers") && init?.method !== "POST")
        body = { results: [app], locations: PLACES };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env["ZINNECTOR_TOKEN"];
  delete process.env["API_KEY"];
});

const run = (...args: string[]) =>
  buildProgram().parseAsync(["node", "zinnector", "apps", ...args]);

describe("where an app runs", () => {
  it("creates in a place named by its city and refuses one that does not exist", async () => {
    await run("create", "shop", "--location", "singapore");
    expect(posts[0]?.body["location"]).toBe("sin");
    await expect(run("create", "shop", "--location", "mars")).rejects.toThrow(/mars/);
    expect(posts).toHaveLength(1);
  });

  it("moves only when told to, and sends no secrets where none are needed", async () => {
    await run("move", "shop");
    await expect(run("move", "shop", "sin")).rejects.toThrow(/--yes/);
    expect(posts).toHaveLength(0);
    await run("move", "shop", "sin", "--yes");
    expect(posts).toEqual([{ path: `/v1/containers/${APP}/move`, body: { location: "sin" } }]);
  });

  it("stops waiting once the app runs in the new place, before the old one is gone", async () => {
    after = "draining";
    await run("move", "shop", "sin", "--yes");
    expect(posts).toHaveLength(1);
  });

  it("starts nothing when the place refuses the app", async () => {
    refusal = { message: "An app can move once every 30 days." };
    await expect(run("move", "shop", "sin", "--yes")).rejects.toThrow(/30 days/);
    expect(posts).toHaveLength(0);
  });

  it("starts nothing while a secret is missing, then takes it from the environment", async () => {
    needed = ["API_KEY"];
    await expect(run("move", "shop", "sin", "--yes")).rejects.toThrow(/API_KEY/);
    expect(posts).toHaveLength(0);
    process.env["API_KEY"] = "unit-test-value";
    await run("move", "shop", "sin", "--yes", "--secrets-from-env");
    expect(posts[0]?.body).toEqual({ location: "sin", secrets: { API_KEY: "unit-test-value" } });
  });
});
