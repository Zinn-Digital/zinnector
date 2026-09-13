import { describe, expect, it } from "vitest";
import { forward, rpcError } from "./mcp.js";

/**
 * `zinnector mcp` — the stdio bridge Claude Desktop launches (W43-54, D25030).
 *
 * ⛔ The live proof is a real client (Claude Code driving this bridge against production); these
 * pin the three behaviours a client would notice first and a reader would never: a notification
 * must get NO reply, a failure must still answer the id that asked, and a pretty-printed body
 * must land as ONE line, because stdio framing is one message per line.
 */

function fakeFetch(status: number, body: string, seen: RequestInit[] = []): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(init ?? {});
    return new Response(status === 202 ? null : body, { status });
  }) as typeof fetch;
}

const opts = { url: "https://api.example.com/v1/mcp", token: "zmcp_live_abc" };

describe("zinnector mcp bridge", () => {
  it("forwards the message verbatim with the bearer token and returns ONE line", async () => {
    const seen: RequestInit[] = [];
    const pretty = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }, null, 2);
    const out = await forward('{"jsonrpc":"2.0","id":1,"method":"tools/list"}', {
      ...opts,
      fetchImpl: fakeFetch(200, pretty, seen),
    });
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain("\n");
    expect(JSON.parse(out[0] ?? "")).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    const headers = seen[0]?.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer zmcp_live_abc");
    expect(seen[0]?.body).toBe('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  });

  it("writes nothing back for a notification the server accepted", async () => {
    const out = await forward('{"jsonrpc":"2.0","method":"notifications/initialized"}', {
      ...opts,
      fetchImpl: fakeFetch(202, ""),
    });
    expect(out).toEqual([]);
  });

  it("answers the id that asked when the token is refused, and names the fix", async () => {
    const out = await forward('{"jsonrpc":"2.0","id":7,"method":"tools/list"}', {
      ...opts,
      fetchImpl: fakeFetch(401, '{"error":"Invalid MCP token."}'),
    });
    const parsed = JSON.parse(out[0] ?? "") as { id: number; error: { message: string } };
    expect(parsed.id).toBe(7);
    expect(parsed.error.message).toContain("ZINN_MCP_TOKEN");
  });

  it("never replies to a failed notification — a strict client would drop the session", async () => {
    const out = await forward('{"jsonrpc":"2.0","method":"notifications/cancelled"}', {
      ...opts,
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as typeof fetch,
    });
    expect(out).toEqual([]);
  });

  it("turns an unparseable line into a JSON-RPC parse error instead of forwarding it", async () => {
    const out = await forward("not json", { ...opts, fetchImpl: fakeFetch(200, "{}") });
    expect(JSON.parse(out[0] ?? "")).toEqual(
      JSON.parse(rpcError(null, -32700, JSON.parse(out[0] ?? "").error.message)),
    );
  });
});
