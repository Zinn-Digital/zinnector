import { afterEach, describe, expect, it, vi } from "vitest";
import { ZinnApi } from "./api.js";
import { ApiError } from "./errors.js";
import { readConfig, saveProfile } from "./config.js";

function respond(status: number, body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
}

const api = () =>
  new ZinnApi({
    token: "zdk_live_x_y",
    api: "https://api.example",
    source: "env",
    profile: undefined,
  });

afterEach(() => vi.unstubAllGlobals());

describe("the engine's error envelope — D25913", () => {
  it("prints the engine's sentence, not its JSON", async () => {
    respond(404, {
      error: {
        code: "NOT_FOUND",
        message: "No repository is connected to this site.",
        request_id: "req_1",
      },
    });
    const err = await api()
      .get("/v1/sites/x/repo/sync")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    const e = err as ApiError;
    expect(e.detail).toContain("No repository is connected to this site.");
    expect(e.detail).not.toContain("{");
    expect(e.code).toBe("NOT_FOUND");
    expect(e.requestId).toBe("req_1");
    // An explained 404 is not the ambiguous "not found, or not in your scope".
    expect(e.message).toBe("not found");
  });

  it("keeps the scope caveat for a bare not-found", async () => {
    respond(404, {
      error: {
        code: "NOT_FOUND",
        message: "The requested resource does not exist or is not in scope.",
        request_id: "r",
      },
    });
    const e = (await api()
      .get("/v1/sites/x")
      .catch((x: unknown) => x)) as ApiError;
    expect(e.message).toBe("not found, or not in your scope");
  });

  it("names each field a 422 refused", async () => {
    respond(422, {
      error: {
        code: "UNPROCESSABLE_ENTITY",
        message: "The request was well-formed but failed validation.",
        request_id: "r",
        details: [
          {
            field: "page_context",
            code: "max_length",
            message: "Ensure this field has no more than 120 characters.",
          },
        ],
      },
    });
    const e = (await api()
      .post("/v1/x", {})
      .catch((x: unknown) => x)) as ApiError;
    expect(e.detail).toContain("page_context: Ensure this field has no more than 120 characters.");
  });
});

describe("saveProfile — a second identity does not take over", () => {
  it("keeps the current profile when a differently named one is added", () => {
    saveProfile("default", { token: "a" }, true);
    saveProfile("ci", { token: "b" });
    expect(readConfig().current).toBe("default");
    expect(readConfig().profiles["ci"]?.token).toBe("b");
  });

  it("a plain `zinnector login` becomes current, whatever was current before", () => {
    // ⛔ W43-81: after `logout`, `removeProfile` promotes a surviving profile — so without this
    // the next plain `login` stored a working sign-in that nothing used, and every command ran
    // as the leftover identity. `login --profile x` still leaves the session alone.
    saveProfile("devtool", { token: "d" }, true);
    saveProfile("default", { token: "a" }, true);
    expect(readConfig().current).toBe("default");
    saveProfile("ci", { token: "b" });
    expect(readConfig().current).toBe("default");
  });
});
