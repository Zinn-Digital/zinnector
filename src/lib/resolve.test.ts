import { describe, expect, it } from "vitest";
import { Command } from "commander";
import type { ZinnApi } from "./api.js";
import { PAGE_LIMIT, listAll } from "./resolve.js";
import { domainName } from "../commands/domains.js";
import { CLI_ROUTE, QUESTION_MAX, withContext } from "../commands/ai.js";
import { profileFrom } from "../commands/auth.js";
import { readyFromStatus } from "../preflight/run.js";

/** A fake transport that serves `total` rows `limit` at a time through the engine's cursor. */
function pagedApi(total: number) {
  const calls: Record<string, unknown>[] = [];
  const api = {
    async get(_path: string, query: Record<string, unknown> = {}) {
      calls.push(query);
      const limit = Number(query["limit"] ?? 50);
      const start = query["cursor"] ? Number(query["cursor"]) : 0;
      const data = Array.from({ length: Math.min(limit, total - start) }, (_, i) => start + i);
      const end = start + data.length;
      return {
        data,
        page: { has_more: end < total, next_cursor: end < total ? String(end) : null },
      };
    },
  };
  return { api: api as unknown as ZinnApi, calls };
}

describe("listAll — D25910", () => {
  it("follows the cursor past the first page, which page/page_size never did", async () => {
    const { api, calls } = pagedApi(PAGE_LIMIT * 2 + 7);
    const rows = await listAll<number>(api, "/v1/sites");
    expect(rows).toHaveLength(PAGE_LIMIT * 2 + 7);
    expect(new Set(rows).size).toBe(rows.length); // no page read twice
    expect(calls).toHaveLength(3);
    // ⛔ The parameters the engine reads — never `page` / `page_size`, which it ignores.
    expect(calls[0]).toMatchObject({ limit: PAGE_LIMIT });
    expect(calls[1]).toMatchObject({ cursor: String(PAGE_LIMIT) });
    expect(calls.every((c) => !("page" in c) && !("page_size" in c))).toBe(true);
  });

  it("reads 51 rows when the engine clamps the page at 50 — the account the old loop truncated", async () => {
    const api = {
      async get(_p: string, q: Record<string, unknown> = {}) {
        const start = q["cursor"] ? Number(q["cursor"]) : 0;
        const data = Array.from({ length: Math.min(50, 51 - start) }, (_, i) => start + i);
        const end = start + data.length;
        return { data, page: { has_more: end < 51, next_cursor: end < 51 ? String(end) : null } };
      },
    } as unknown as ZinnApi;
    expect(await listAll<number>(api, "/v1/sites")).toHaveLength(51);
  });

  it("stops when a server repeats its cursor instead of looping for ever", async () => {
    const api = {
      async get() {
        return { data: [1], page: { has_more: true, next_cursor: "same" } };
      },
    } as unknown as ZinnApi;
    expect(await listAll<number>(api, "/v1/x")).toHaveLength(2);
  });

  it("returns an unpaginated array as it is", async () => {
    const api = { get: async () => [1, 2, 3] } as unknown as ZinnApi;
    expect(await listAll<number>(api, "/v1/sites/x/deployments")).toEqual([1, 2, 3]);
  });
});

describe("domainName — D25911", () => {
  it("reads `fqdn`, which is what the engine sends", () => {
    expect(domainName({ id: "d", fqdn: "example.com" })).toBe("example.com");
    expect(domainName({ id: "d" })).toBe("");
  });
});

describe("withContext — D25914", () => {
  it("never lets the project description push the question past the engine's limit", () => {
    const q = "why is my deploy failing?";
    expect(withContext(q, "x".repeat(10_000)).length).toBeLessThanOrEqual(QUESTION_MAX);
    expect(withContext(q, "x".repeat(10_000)).startsWith(q)).toBe(true);
    expect(withContext(q, undefined)).toBe(q);
  });

  it("sends a route the engine's `page_context` pattern accepts", () => {
    expect(CLI_ROUTE).toMatch(/^\/[A-Za-z0-9/_.:@%-]*$/);
    expect(CLI_ROUTE.length).toBeLessThanOrEqual(120);
  });
});

describe("profileFrom — a subcommand's --profile is not swallowed by the root's", () => {
  it("honours `zinnector login --profile ci`", () => {
    const program = new Command().option("--profile <name>");
    let seen: string | undefined;
    program
      .command("login")
      .option("--profile <name>")
      .action((opts: { profile?: string }) => {
        seen = profileFrom(program, opts.profile);
      });
    program.parse(["node", "zinnector", "login", "--profile", "ci"]);
    expect(seen).toBe("ci");
  });
});

describe("readyFromStatus", () => {
  it("answers provisioning from the site's own status when /hosting cannot", () => {
    expect(readyFromStatus("active")).toBe(true);
    expect(readyFromStatus("provisioning")).toBe(false);
    expect(readyFromStatus("pending")).toBe(false);
    expect(readyFromStatus("failed")).toBeNull();
    expect(readyFromStatus(undefined)).toBeNull();
  });
});
