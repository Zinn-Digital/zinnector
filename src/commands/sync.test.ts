import { describe, expect, it } from "vitest";
import type { ZinnApi } from "../lib/api.js";
import { ApiError, ZinnectorError } from "../lib/errors.js";
import type { Site } from "../lib/types.js";
import { reconnectRemedy } from "./sync.js";

const SITE = { id: "s1", name: "demo", primary_domain: "demo.example.com" } as unknown as Site;

/** A transport that answers `/repo` with a connected repository, and counts the reads. */
function repoApi(fullName: string | null) {
  const reads: string[] = [];
  const api = {
    async get(path: string) {
      reads.push(path);
      if (fullName === null) throw new Error("no repository");
      return { full_name: fullName };
    },
  };
  return { api: api as unknown as ZinnApi, reads };
}

const credentialRefusal = () =>
  new ApiError({
    status: 422,
    message: "the API could not accept those values",
    detail: "This GitHub connection has no usable credential. Reconnect the account and try again.",
    remedy: "zinnector --help",
  });

describe("reconnectRemedy — D25924", () => {
  it("replaces `zinnector --help` with the command that actually reconnects", async () => {
    const { api } = repoApi("Zinn-Digital/w4381-zinnector-proof");
    const out = await reconnectRemedy(api, SITE, credentialRefusal());
    expect(out).toBeInstanceOf(ZinnectorError);
    const err = out as ZinnectorError;
    expect(err.remedy).toBe(
      "zinnector link demo.example.com --repo Zinn-Digital/w4381-zinnector-proof",
    );
    // the server's own sentence is what a person acts on — it must survive the remap
    expect(err.detail).toContain("no usable credential");
  });

  it("still names the site when the repository cannot be read", async () => {
    const { api } = repoApi(null);
    const err = (await reconnectRemedy(api, SITE, credentialRefusal())) as ZinnectorError;
    expect(err.remedy).toBe("zinnector link demo.example.com");
  });

  it("leaves every other failure exactly as it was — including a 422 about something else", async () => {
    const { api, reads } = repoApi("x/y");
    const other = new ApiError({
      status: 422,
      message: "the API could not accept those values",
      detail: "branch: no such branch on the repository",
      remedy: "zinnector --help",
    });
    expect(await reconnectRemedy(api, SITE, other)).toBe(other);
    const notFound = new ApiError({ status: 404, message: "not found", remedy: "zinnector sites" });
    expect(await reconnectRemedy(api, SITE, notFound)).toBe(notFound);
    const plain = new Error("socket hang up");
    expect(await reconnectRemedy(api, SITE, plain)).toBe(plain);
    // ⭐ §2.44: a remap that never reads the repository would pass the two cases above by
    // doing nothing at all. Nothing was read here, and the first test proves it does read.
    expect(reads).toEqual([]);
  });
});
