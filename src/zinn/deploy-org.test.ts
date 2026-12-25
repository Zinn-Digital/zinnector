// `zinn deploy` with an API key: the first app goes to the key's own organisation, unasked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.hoisted(() => {
  process.env["ZINNECTOR_CONFIG_DIR"] = `/nonexistent-zinn-deploy-org-test-${process.pid}`;
});

vi.mock("../lib/git.js", () => ({
  originUrl: vi.fn(async () => "https://github.com/acme/shop.git"),
  dirtyPaths: vi.fn(async () => []),
  currentBranch: vi.fn(async () => "main"),
  git: vi.fn(async () => ({ code: 0, stdout: "0\n", stderr: "" })),
}));

import { buildZinnProgram } from "./program.js";

const OWN = "01a2a700-0000-7000-8000-0000000000aa";
const OTHER = "01a2a700-0000-7000-8000-0000000000bb";
const READ_ONLY = "01a2a700-0000-7000-8000-0000000000cc";
const APP = "01a2a700-0000-7000-8000-000000000001";

/** The platform as it answers: creating without an organisation is a 404 when several are in reach. */
function platform(currentKey: unknown, status = 200): string[] {
  const created: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const json = (body: unknown, code = 200): Response =>
        new Response(JSON.stringify(body), {
          status: code,
          headers: { "content-type": "application/json" },
        });
      const missing = { error: { code: "NOT_FOUND", message: "Not found." } };
      if (u.pathname === "/v1/api-keys/current") return json(currentKey, status);
      if (u.pathname === "/v1/containers" && init?.method === "POST") {
        const org = u.searchParams.get("org_id");
        if (!org || org === READ_ONLY) return json(missing, 404);
        created.push(org);
        return json({ id: APP, name: "shop", host: "shop.zinndeploy.app" }, 201);
      }
      if (u.pathname.startsWith(`/v1/containers/${APP}/builds`))
        return json({ id: "b1", number: 1, status: "succeeded", detail: "" }, 201);
      return json(missing, 404);
    }),
  );
  return created;
}

async function deploy(...extra: string[]): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "zinn-deploy-org-"));
  await buildZinnProgram()
    .exitOverride()
    .parseAsync(["node", "zinn", "deploy", dir, ...extra]);
}

beforeEach(() => {
  process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(() => {
  delete process.env["ZINNECTOR_TOKEN"];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("zinn deploy, an API key and its organisation", () => {
  it("creates the app in the key's own organisation without --org", async () => {
    const created = platform({ org_id: OWN });
    await deploy();
    expect(created).toEqual([OWN]);
  });

  it("--org wins over the key's own organisation", async () => {
    const created = platform({ org_id: OWN });
    await deploy("--org", OTHER);
    expect(created).toEqual([OTHER]);
  });

  it("a key that may not create apps in its own organisation is told so", async () => {
    const created = platform({ org_id: READ_ONLY });
    await expect(deploy()).rejects.toMatchObject({
      message: "this API key may not create apps in its own organisation",
    });
    expect(created).toEqual([]);
  });

  it("a key that may not read its organisation is told to name one", async () => {
    const created = platform({ error: { code: "FORBIDDEN", message: "No." } }, 403);
    await expect(deploy()).rejects.toMatchObject({
      message: "say which organisation the new app belongs to",
      remedy: expect.stringContaining("--org") as unknown,
    });
    expect(created).toEqual([]);
  });
});
