import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../program.js";

/** An engine that answers every call with this status. */
function answer(status: number): void {
  process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ code: "not_found", message: "Not found." }), {
          status,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
}

const call = (id: string, param: string) =>
  buildProgram().parseAsync(["node", "zinnector", "api", "call", id, "-p", param]);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env["ZINNECTOR_TOKEN"];
});

describe("api call on an operation that is not open yet", () => {
  it("says so instead of a bare not found", async () => {
    answer(404);
    await expect(call("getContainerServerMove", "appId=a1")).rejects.toThrow("not open yet");
  });

  it("leaves the answer of an open operation alone", async () => {
    answer(404);
    await expect(call("getContainer", "appId=a1")).rejects.not.toThrow("not open yet");
  });
});
