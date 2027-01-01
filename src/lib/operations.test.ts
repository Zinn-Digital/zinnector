import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findOperation, OPERATIONS, parsePairs, planCall } from "./operations.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("operation catalogue (generated from openapi/openapi.yaml)", () => {
  it("is not stale against the spec", () => {
    // Exit 1 means the committed operations.json differs from what the spec produces.
    expect(() =>
      execFileSync("python3", [join(ROOT, "scripts", "cli-genoperations.py"), "--check"], {
        stdio: "pipe",
      }),
    ).not.toThrow();
    // 120 s: this spawns python over the whole spec, so the default 5 s measures box load, not staleness.
  }, 120_000);

  it("covers the sites and DNS operations", () => {
    for (const id of ["listSites", "createDnsRecord"]) expect(findOperation(id).id).toBe(id);
    expect(OPERATIONS.length).toBeGreaterThan(1000);
  });

  it("has unique operation ids", () => {
    expect(new Set(OPERATIONS.map((o) => o.id)).size).toBe(OPERATIONS.length);
  });

  it("shows no internal tracker id in a summary", () => {
    // The yaml cites build-plan rows (two or three letters, a dash and a number) for us; `zinnector api`
    // prints the summary to a customer, so the generator strips them. 195 rows carried one.
    const tracker =
      /(?<![\w/.-])(?:P[0-9]{1,2}[a-c]?|PF|za|zs|ANS|GAP)-[0-9]{2,4}[a-z]?(?![\w-])|\bD[0-9]{4,6}\b|CLAUDE\.[m]d/;
    const bad = OPERATIONS.filter((o) => tracker.test(o.summary)).map(
      (o) => `${o.id}: ${o.summary}`,
    );
    expect(bad).toEqual([]);
    expect(tracker.test(`Apply several at once (${["P3", "070"].join("-")}).`)).toBe(true);
    expect(tracker.test(`Approve a hold-out (${["za", "202"].join("-")}).`)).toBe(true);
    expect(tracker.test("PHP 8.3 on port 2083, HTTP-2")).toBe(false);
  });

  it("lists no operation that answers 404 to every API client", () => {
    const shut = OPERATIONS.filter((o) =>
      /^\/v1\/(?:github-app\/(?:sign-in|install)|public\/app-signin)(?:\/|$)/.test(o.path),
    ).map((o) => o.id);
    expect(shut).toEqual([]);
    // The neighbours that do work stay.
    for (const id of ["listContainerBookings", "getContainerBooking"])
      expect(findOperation(id).id).toBe(id);
  });

  it("suggests near matches for an unknown id", () => {
    let remedy = "";
    try {
      findOperation("listSite");
    } catch (e) {
      remedy = (e as { remedy: string }).remedy;
    }
    expect(remedy).toMatch(/listSites/);
  });
});

describe("planCall", () => {
  it("fills and encodes path parameters", () => {
    const c = planCall(findOperation("createDnsRecord"), { domainId: "a b" }, {}, { type: "A" });
    expect(c.path).toBe("/v1/domains/a%20b/dns/records");
    expect(c.method).toBe("POST");
  });

  it("refuses a missing path parameter, an unknown query and a body on a GET", () => {
    expect(() => planCall(findOperation("createDnsRecord"), {}, {}, {})).toThrow(/domainId/);
    expect(() => planCall(findOperation("listSites"), {}, { nope: "1" })).toThrow(/no query/);
    expect(() => planCall(findOperation("listSites"), {}, {}, {})).toThrow(/no request body/);
  });

  it("parses name=value pairs", () => {
    expect(parsePairs(["a=b=c"], "--query")).toEqual({ a: "b=c" });
    expect(() => parsePairs(["x"], "--query")).toThrow(/name=value/);
  });
});
