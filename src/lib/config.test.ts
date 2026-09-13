import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCredentials } from "./config.js";
import { ZinnectorError } from "./errors.js";

/**
 * The "not signed in" message is customer-facing copy that no other gate reads (D22515).
 *
 * ⛔⛔ It used to assert that a per-organisation API key is *the* way in, and tell the reader
 * to create one — which is impossible for an **invited collaborator**, who has no organisation
 * and is precisely the person the per-site features exist for. The device flow built for them
 * was one line below, unmentioned in the sentence that explains the product.
 *
 * ⭐ These assert the PROPERTY rather than the wording, so a later rewrite is free to change
 * the copy and is not free to re-invert it: the browser path must come first, and the message
 * must not instruct anybody to create a key. Exact-string assertions on prose rot in a week
 * and get deleted; a property survives being reworded.
 */
describe("the credential error a person actually reads", () => {
  let dir: string;
  const saved = { ...process.env };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zinnector-cfg-"));
    process.env["ZINNECTOR_CONFIG_DIR"] = dir;
    delete process.env["ZINNECTOR_TOKEN"];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
  });

  function detail(): string {
    try {
      resolveCredentials();
    } catch (err) {
      if (err instanceof ZinnectorError) return `${err.detail ?? ""}`;
      throw err;
    }
    throw new Error("resolveCredentials did not refuse on an empty config");
  }

  it("offers the browser sign-in BEFORE the API key", () => {
    const d = detail().toLowerCase();
    const browser = d.indexOf("browser");
    const key = d.indexOf("api key");
    expect(browser, "the message never mentions signing in through a browser").toBeGreaterThan(-1);
    expect(key, "the message never mentions the API key alternative").toBeGreaterThan(-1);
    // ⛔ THE LEG THAT FAILS ON THE OLD MESSAGE: it opened "Zinnector talks to the Zinn Digital
    // API with a per-org API key" and reached "browser" only via `login`'s remedy line, i.e.
    // never in this string at all.
    expect(browser, "the API key is offered before the browser sign-in").toBeLessThan(key);
  });

  it("does not tell somebody with no organisation to go and create a key", () => {
    // An invited collaborator cannot create an organisation API key. Telling them to is a
    // dead end dressed as a remedy — worse than saying nothing, because they will try.
    expect(detail()).not.toMatch(/create one|create an api key/i);
  });

  it("still names the API key as the option for CI and shared machines", () => {
    // ⛔ The negative twin. "Remove every mention of the key" also passes the two cases above
    // and would break every CI user, so the message must keep offering it.
    expect(detail()).toMatch(/api key/i);
  });

  it("honours ZINNECTOR_TOKEN, which is not restricted to API keys", () => {
    // The retracted claim that started this: the env token is passed through whatever it is.
    process.env["ZINNECTOR_TOKEN"] = "a-token-of-any-kind";
    expect(resolveCredentials().token).toBe("a-token-of-any-kind");
    expect(resolveCredentials().source).toBe("env");
  });
});
