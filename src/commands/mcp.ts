import type { Command } from "commander";
import { createInterface } from "node:readline";
import { VERSION } from "../version.js";
import { ZinnectorError } from "../lib/errors.js";
import { DEFAULT_API } from "../lib/config.js";

/**
 * `zinnector mcp` — a stdio bridge to the hosted Zinn Digital MCP server (W43-54, D25030).
 *
 * ⛔⛔ **Why this exists.** Claude Desktop launches MCP servers as LOCAL processes from
 * `claude_desktop_config.json`; that file has no way to say "this URL, with this header". The
 * dashboard used to hand Desktop users the same `{url, headers}` block it gave everyone, which
 * Desktop cannot use. The usual answer is `npx mcp-remote`, and it is not ours to recommend:
 * that package changed maintainer on 2026-09-11 and shipped eleven releases in six hours — not
 * something to `npx -y` with a customer's hosting credential in its environment. This is ~100
 * lines in a package we already publish.
 *
 * ⭐ It is deliberately dumb. One JSON-RPC message per stdin line is POSTed to the endpoint
 * unchanged and the JSON body that comes back is written to stdout as one line. It adds no
 * tools, rewrites no results and holds no state — so what an agent sees through the bridge is
 * byte-for-byte what `/v1/mcp` answered, and every guard (scopes, confirmation, spend cap,
 * audit) stays on the server where it is enforced.
 *
 * ⛔ The token is read from `ZINN_MCP_TOKEN` and never from `argv`: an argument list is readable
 * by every process on the machine, and a config file's `env` block is not.
 */

export const TOKEN_ENV = "ZINN_MCP_TOKEN";
export const URL_ENV = "ZINN_MCP_URL";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
}

/** The JSON-RPC error a failed HTTP round-trip becomes, so the client is never left waiting. */
export function rpcError(id: JsonRpcMessage["id"], code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

/**
 * Forward one line. Returns the line(s) to write to stdout — none for a notification the server
 * accepted with `202`.
 *
 * ⛔ A message with no `id` is a notification: nothing may be written back for it, even on a
 * failure, or a strict client reads an unsolicited response and drops the session.
 */
export async function forward(
  line: string,
  opts: { url: string; token: string; fetchImpl?: typeof fetch },
): Promise<string[]> {
  const trimmed = line.trim();
  if (!trimmed) return [];
  let parsed: JsonRpcMessage | JsonRpcMessage[];
  try {
    parsed = JSON.parse(trimmed) as JsonRpcMessage | JsonRpcMessage[];
  } catch {
    return [rpcError(null, -32700, "Parse error: each line must be one JSON-RPC message.")];
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const id = first?.id;
  const expectsReply = Array.isArray(parsed)
    ? parsed.some((m) => m.id !== undefined)
    : id !== undefined;

  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${opts.token}`,
        "user-agent": `zinnector/${VERSION} (mcp bridge)`,
      },
      body: trimmed,
    });
  } catch {
    return expectsReply
      ? [rpcError(id, -32603, `Could not reach ${opts.url}. Check your connection and try again.`)]
      : [];
  }
  if (res.status === 202 || res.status === 204) return [];
  const text = await res.text();
  if (res.ok) {
    try {
      // Re-serialised so a pretty-printed body still lands as ONE stdio line.
      return [JSON.stringify(JSON.parse(text))];
    } catch {
      return expectsReply ? [rpcError(id, -32603, "The server answered with invalid JSON.")] : [];
    }
  }
  if (!expectsReply) return [];
  if (res.status === 401) {
    return [
      rpcError(
        id,
        -32001,
        `The MCP token was refused. Create a new connection in the dashboard (AI tools) and update ${TOKEN_ENV}.`,
      ),
    ];
  }
  if (res.status === 429) {
    return [rpcError(id, -32002, "Too many requests on this connection. Wait a moment and retry.")];
  }
  return [rpcError(id, -32603, `The MCP server answered HTTP ${res.status}.`)];
}

export function registerMcp(program: Command): void {
  program
    .command("mcp")
    .description(
      "run a stdio bridge to the hosted MCP server — for Claude Desktop and other local-only clients",
    )
    .addHelpText(
      "after",
      `
Reads ${TOKEN_ENV} (the zmcp_… token from the dashboard's AI tools page) and, optionally,
${URL_ENV} (default ${DEFAULT_API}/v1/mcp). It speaks MCP on stdin/stdout, so it is
started BY your AI client, not by you:

  claude_desktop_config.json
  {
    "mcpServers": {
      "zinn": {
        "command": "npx",
        "args": ["-y", "zinnector@${VERSION}", "mcp"],
        "env": { "${TOKEN_ENV}": "zmcp_live_…" }
      }
    }
  }

Clients that support remote servers (Claude Code, Cursor) should connect to the URL directly.
`,
    )
    .action(async () => {
      const token = process.env[TOKEN_ENV]?.trim();
      if (!token) {
        throw new ZinnectorError({
          message: `${TOKEN_ENV} is not set`,
          detail:
            "Create a connection on the dashboard's AI tools page and put its token in the env block of your client's config. It is never read from the command line.",
          remedy: `${TOKEN_ENV}=zmcp_live_… zinnector mcp`,
        });
      }
      const url = process.env[URL_ENV]?.trim() || `${DEFAULT_API}/v1/mcp`;
      process.stderr.write(`zinnector ${VERSION}: MCP bridge to ${url}\n`);

      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      // ⛔ In order: a client may send `initialize` and then `tools/list` on the next line
      // without waiting, and answering them out of order breaks the handshake.
      let chain: Promise<void> = Promise.resolve();
      rl.on("line", (line) => {
        chain = chain.then(async () => {
          for (const out of await forward(line, { url, token })) process.stdout.write(`${out}\n`);
        });
      });
      await new Promise<void>((done) => rl.once("close", () => void chain.then(done)));
    });
}
