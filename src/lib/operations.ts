import catalogue from "../generated/operations.json" with { type: "json" };
import { ZinnectorError } from "./errors.js";

/**
 * Every operation in `openapi/openapi.yaml`, emitted by `scripts/cli-genoperations.py`.
 * Never edit the JSON; regenerate it (CLAUDE.md §2.5, §2.32).
 */
export interface Operation {
  id: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  tag: string;
  summary: string;
  pathParams: string[];
  queryParams: string[];
  hasBody: boolean;
}

type Row = [string, string, string, string, string, string[], string[], boolean];

export const OPERATIONS: Operation[] = (catalogue as unknown as Row[]).map((r) => ({
  id: r[0],
  method: r[1] as Operation["method"],
  path: r[2],
  tag: r[3],
  summary: r[4],
  pathParams: r[5],
  queryParams: r[6],
  hasBody: r[7],
}));

export function findOperation(id: string): Operation {
  const exact = OPERATIONS.find((o) => o.id === id);
  if (exact) return exact;
  // Shortest first: the closest spelling of what was typed is the shortest id containing it.
  const near = OPERATIONS.filter((o) => o.id.toLowerCase().includes(id.toLowerCase()))
    .sort((a, b) => a.id.length - b.id.length)
    .slice(0, 5)
    .map((o) => o.id);
  throw new ZinnectorError({
    message: `no API operation is called "${id}"`,
    remedy: near.length
      ? `did you mean: ${near.join(", ")}? \`zinnector api list <text>\` searches them all`
      : "`zinnector api list <text>` searches every operation",
  });
}

export function searchOperations(text?: string): Operation[] {
  if (!text) return OPERATIONS;
  const t = text.toLowerCase();
  return OPERATIONS.filter((o) =>
    `${o.id} ${o.method} ${o.path} ${o.tag} ${o.summary}`.toLowerCase().includes(t),
  );
}

export function parsePairs(pairs: string[], what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const i = p.indexOf("=");
    if (i < 1) {
      throw new ZinnectorError({
        message: `${what} "${p}" is not name=value`,
        remedy: `write it as ${what} name=value`,
      });
    }
    out[p.slice(0, i)] = p.slice(i + 1);
  }
  return out;
}

export interface Call {
  method: Operation["method"];
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

/** Turn an operation plus the user's arguments into one request, refusing what cannot be sent. */
export function planCall(
  op: Operation,
  pathArgs: Record<string, string>,
  queryArgs: Record<string, string>,
  body?: unknown,
): Call {
  for (const k of Object.keys(pathArgs)) {
    if (!op.pathParams.includes(k)) {
      throw new ZinnectorError({
        message: `${op.id} has no path parameter "${k}"`,
        remedy: `its path is ${op.path}`,
      });
    }
  }
  const missing = op.pathParams.filter((p) => !(p in pathArgs));
  if (missing.length > 0) {
    throw new ZinnectorError({
      message: `${op.id} needs ${missing.map((m) => `--path ${m}=<value>`).join(" ")}`,
      remedy: `its path is ${op.path}`,
    });
  }
  for (const k of Object.keys(queryArgs)) {
    if (!op.queryParams.includes(k)) {
      throw new ZinnectorError({
        message: `${op.id} has no query parameter "${k}"`,
        remedy: op.queryParams.length
          ? `it takes: ${op.queryParams.join(", ")}`
          : "it takes no query parameters",
      });
    }
  }
  if (body !== undefined && !op.hasBody) {
    throw new ZinnectorError({
      message: `${op.id} takes no request body`,
      remedy: "remove --data",
    });
  }
  const path = op.path.replace(/\{([^}]+)\}/g, (_m, name: string) =>
    encodeURIComponent(pathArgs[name] ?? ""),
  );
  return { method: op.method, path, query: queryArgs, ...(body !== undefined ? { body } : {}) };
}
