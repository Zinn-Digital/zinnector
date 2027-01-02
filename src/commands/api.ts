import type { Command } from "commander";
import { readFileSync } from "node:fs";
import { ZinnApi } from "../lib/api.js";
import { ZinnectorError } from "../lib/errors.js";
import { findOperation, parsePairs, planCall, searchOperations } from "../lib/operations.js";
import { data, heading, log, pc, table } from "../lib/ui.js";

function readBody(arg: string): unknown {
  let raw = arg;
  if (arg === "-") raw = readFileSync(0, "utf8");
  else if (arg.startsWith("@")) raw = readFileSync(arg.slice(1), "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    throw new ZinnectorError({
      message: "--data is not valid JSON",
      remedy: "pass a JSON document, @file.json or - to read stdin",
    });
  }
}

function collect(v: string, prev: string[]): string[] {
  return [...prev, v];
}

/** The engine answers an operation that is not open yet with a bare "not found" or a refusal. */
function notOpenYet(op: { id: string; summary: string }, e: unknown): unknown {
  if (!op.summary.startsWith("Not open yet") || !(e instanceof ZinnectorError)) return e;
  return new ZinnectorError({
    message: `${op.id} is not open yet; nothing was changed`,
    detail: `The platform answered: ${e.message}`,
    remedy: "zinnector api list",
    exitCode: e.exitCode,
  });
}

/** `zinnector api`: call any operation in the OpenAPI spec (the catalogue is generated from it). */
export function registerApi(program: Command): void {
  const api = program
    .command("api")
    .description("call any API operation by its operationId (generated from the OpenAPI spec)");

  api
    .command("list")
    .argument("[text]", "only operations whose id, path, tag or summary contain this")
    .description("list the API operations")
    .option("--json", "machine-readable output")
    .action((text: string | undefined, opts: { json?: boolean }) => {
      const ops = searchOperations(text);
      if (opts.json) {
        data(JSON.stringify(ops, null, 2));
        return;
      }
      heading("API operations", `${ops.length}`);
      table(
        ops.map((o) => [pc.bold(o.id), o.method, o.path, pc.dim(o.summary)]),
        { head: ["operation", "method", "path", "summary"] },
      );
      log.plain("");
    });

  api
    .command("call")
    .argument("<operationId>", "the operationId from `zinnector api list`")
    .description("call one operation and print the JSON response")
    .option("-p, --path <name=value>", "a path parameter (repeatable)", collect, [])
    .option("-q, --query <name=value>", "a query parameter (repeatable)", collect, [])
    .option("-d, --data <json|@file|->", "the request body")
    .option("--org <id>", "act for this organisation (sent as the organisation header)")
    .option("--dry-run", "print the request instead of sending it")
    .action(
      async (
        id: string,
        opts: { path: string[]; query: string[]; data?: string; org?: string; dryRun?: boolean },
      ) => {
        const op = findOperation(id);
        const call = planCall(
          op,
          parsePairs(opts.path, "--path"),
          parsePairs(opts.query, "--query"),
          opts.data === undefined ? undefined : readBody(opts.data),
        );
        if (opts.dryRun) {
          data(JSON.stringify(call, null, 2));
          return;
        }
        const client = ZinnApi.fromEnv(program.opts()["profile"]);
        const sent = client.request<unknown>(call.path, {
          method: call.method,
          query: call.query,
          ...(call.body !== undefined ? { body: call.body } : {}),
          ...(call.method !== "GET" ? { idempotent: true } : {}),
          ...(opts.org ? { org: opts.org } : {}),
        });
        const res = await sent.catch((e: unknown) => {
          throw notOpenYet(op, e);
        });
        data(JSON.stringify(res ?? null, null, 2));
        client.warnIfThrottled();
      },
    );
}
