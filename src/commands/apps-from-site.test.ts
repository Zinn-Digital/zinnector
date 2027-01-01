import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../program.js";

const SITE = "01a00031-0000-7000-8000-000000000031";
const APP = "01a00032-0000-7000-8000-000000000032";
const ORG = "01a00022-0000-7000-8000-000000000022";

const state = (over: Record<string, unknown> = {}) => ({
  open: true,
  suits: true,
  source: "git",
  reason: null,
  env_names: ["API_KEY"],
  form_needs_domain: false,
  apps: [{ id: APP, name: "shop", host: "shop-1.zinndeploy.app", in_use: true }],
  ...over,
});

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

function stubApi(got: unknown, answer: { status: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      calls.push({ method, url: u, body: init?.body ? JSON.parse(String(init.body)) : {} });
      const reply = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (method === "POST") return reply(answer.body, answer.status);
      if (u.includes("/v1/api-keys/current")) return reply({ org_id: ORG });
      if (u.includes("/zinn-deploy")) return reply(got);
      return reply({
        id: SITE,
        name: "bakery",
        primary_domain: "bakery.example",
        status: "active",
      });
    }),
  );
  return calls;
}

const STARTED = {
  status: 201,
  body: {
    app: { id: APP, name: "bakery", host: "bakery-1.zinndeploy.app", plan: "ctr_free" },
    build: { id: "b", number: 1, status: "queued" },
    env_copied: [],
    env_skipped: [],
  },
};

async function run(...args: string[]): Promise<void> {
  process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await buildProgram().parseAsync(["node", "zinnector", "apps", "from-site", SITE, ...args]);
  } finally {
    out.mockRestore();
    err.mockRestore();
    delete process.env["ZINNECTOR_TOKEN"];
  }
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST");

afterEach(() => vi.unstubAllGlobals());

describe("zinnector apps from-site", () => {
  it("puts the site on a new free app, and copies no variable unasked", async () => {
    const calls = stubApi(state(), STARTED);
    await run("--no-wait");
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]?.url).toContain(`/v1/sites/${SITE}/zinn-deploy`);
    expect(posts(calls)[0]?.body).toEqual({ plan: "ctr_free", copy_env: false });
  });

  it("replaces a live app only after --yes", async () => {
    const calls = stubApi(state(), STARTED);
    await expect(run("--app", "shop", "--no-wait")).rejects.toThrow(/shows something else now/);
    expect(posts(calls)).toHaveLength(0);
    await run("--app", "shop", "--yes", "--copy-env", "--no-wait");
    expect(posts(calls)[0]?.body).toEqual({ app_id: APP, confirm_replace: true, copy_env: true });
  });

  it("says why a site cannot go, and starts nothing", async () => {
    const calls = stubApi(state({ suits: false, reason: "needs_own_server" }), STARTED);
    await expect(run("--no-wait")).rejects.toThrow(/cannot go to Zinn® Deploy/);
    expect(posts(calls)).toHaveLength(0);
  });

  it("sends the person to the site's Deploy page when no plan is free", async () => {
    stubApi(state(), { status: 402, body: { code: "needs_plan", detail: "No plan" } });
    await expect(run("--no-wait")).rejects.toMatchObject({
      remedy: expect.stringContaining(`/sites/${SITE}/deploy`),
    });
  });

  it("names both ways on when the account's free app is used", async () => {
    stubApi(state(), { status: 409, body: { code: "free_one", detail: "One free app" } });
    await expect(run("--no-wait")).rejects.toMatchObject({
      detail: "One free app",
      remedy: expect.stringMatching(/--plan .*--app /),
    });
  });
});
