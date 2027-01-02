// `zinn deploy` with nobody signed in starts a 24-hour trial and prints the claim link.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A config dir with no profile in it: "nobody is signed in" on this machine.
vi.hoisted(() => {
  process.env["ZINNECTOR_CONFIG_DIR"] = `/nonexistent-zinn-trial-test-${process.pid}`;
});

vi.mock("../lib/git.js", () => ({
  originUrl: vi.fn(async () => "git@github.com:acme/shop.git"),
  dirtyPaths: vi.fn(async () => []),
  currentBranch: vi.fn(async () => "main"),
  git: vi.fn(async () => ({ code: 0, stdout: "0\n", stderr: "" })),
}));

import { buildZinnProgram } from "./program.js";
import { ZinnectorError } from "../lib/errors.js";

const TOKEN = "tok_abcdefghijklmnopqrstuvwxyz0123456789";
const CLAIM = `https://app.zinndigital.com/deploy/claim#${TOKEN}`;

interface Seen {
  method: string;
  url: string;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
}

function stub(
  seen: Seen[],
  finalBuild = "succeeded",
  failure: Record<string, string> = {},
  statuses: string[] = ["running"],
): void {
  let polls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      seen.push({
        method: init?.method ?? "GET",
        url: u,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      const base = {
        app_id: "01a2a700-0000-7000-8000-000000000001",
        name: "shop",
        url: "https://shop-a1b2c3.zinncontainers.com",
        status: "created",
        expires_at: "2026-12-25T12:00:00+00:00",
      };
      const json = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (u.endsWith("/v1/public/deploy/trial"))
        return json(
          { ...base, build_status: "queued", claim_token: TOKEN, claim_url: CLAIM, build_id: "b1" },
          201,
        );
      if (u.endsWith("/v1/public/deploy/trial/status")) {
        const status = statuses[Math.min(polls, statuses.length - 1)];
        polls += 1;
        return json({ ...base, status, build_status: finalBuild, ...failure });
      }
      return json({ error: { code: "unexpected", message: u } }, 500);
    }),
  );
}

let out: string[];

async function run(args: string[]): Promise<void> {
  const w = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out.push(String(c));
    return true;
  });
  const e = vi.spyOn(process.stderr, "write").mockImplementation((c) => {
    out.push(String(c));
    return true;
  });
  const l = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out.push(a.join(" "));
  });
  try {
    await buildZinnProgram().parseAsync(["node", "zinn", ...args]);
  } finally {
    w.mockRestore();
    e.mockRestore();
    l.mockRestore();
  }
}

describe("zinn deploy with no key", () => {
  beforeEach(() => {
    out = [];
    delete process.env["ZINNECTOR_TOKEN"];
  });
  afterEach(() => vi.unstubAllGlobals());

  it("starts a trial of the pushed branch with no Authorization and prints the claim link", async () => {
    const seen: Seen[] = [];
    stub(seen);
    const dir = mkdtempSync(join(tmpdir(), "zinn-trial-"));
    await run(["deploy", dir]);
    const start = seen.find((s) => s.url.endsWith("/v1/public/deploy/trial"));
    expect(start?.method).toBe("POST");
    expect(start?.body).toEqual({ git_url: "https://github.com/acme/shop.git", git_ref: "main" });
    // Anonymous: no credential travels, and nothing but the two public endpoints is called.
    for (const s of seen) expect(Object.keys(s.headers)).not.toContain("Authorization");
    expect(seen.every((s) => s.url.includes("/v1/public/deploy/trial"))).toBe(true);
    // The status poll carries the token in the BODY, never the URL.
    const poll = seen.find((s) => s.url.endsWith("/status"));
    expect(poll?.body).toEqual({ claim_token: TOKEN });
    const text = out.join("");
    expect(text).toContain(CLAIM);
    expect(text).toContain("https://shop-a1b2c3.zinncontainers.com");
  }, 20_000);

  it("a failed trial build is an error that still names the claim link", async () => {
    stub([], "failed");
    const dir = mkdtempSync(join(tmpdir(), "zinn-trial-"));
    await expect(run(["deploy", dir])).rejects.toSatisfy(
      (err: unknown) => err instanceof ZinnectorError && String(err.detail).includes(CLAIM),
    );
  }, 20_000);

  it.each([
    [{ failure_code: "unknown_stack", failure_file: "" }, "add a Dockerfile. Claim the app"],
    [
      { failure_code: "missing_library", failure_file: "libatomic.so.1" },
      "Reason: missing library (libatomic.so.1). Claim the app",
    ],
    [{ failure_code: "", failure_file: "" }, "Claim the app"],
  ])(
    "a failed trial build says why: %o",
    async (failure, text) => {
      stub([], "failed", failure);
      const dir = mkdtempSync(join(tmpdir(), "zinn-trial-"));
      await expect(run(["deploy", dir])).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ZinnectorError &&
          String(err.detail).includes(text) &&
          String(err.detail).startsWith("Claim") === (failure.failure_code === ""),
      );
    },
    20_000,
  );

  describe("a built app that does not run yet", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => vi.useRealTimers());

    /** Runs the deploy while the clock is driven; gives the error it ended with, if any. */
    async function deployed(): Promise<ZinnectorError | undefined> {
      const dir = mkdtempSync(join(tmpdir(), "zinn-trial-"));
      let done = false;
      const end = run(["deploy", dir]).then(
        () => undefined,
        (err: unknown) => err as ZinnectorError,
      );
      void end.finally(() => (done = true));
      for (let i = 0; i < 400 && !done; i += 1) await vi.advanceTimersByTimeAsync(1000);
      expect(done).toBe(true);
      return end;
    }
    const polls = (seen: Seen[]): number => seen.filter((s) => s.url.endsWith("/status")).length;

    it("is released only once it runs", async () => {
      const seen: Seen[] = [];
      stub(seen, "succeeded", {}, ["created", "deploying", "deploying", "running"]);
      expect(await deployed()).toBeUndefined();
      expect(polls(seen)).toBe(4);
      expect(out.join("")).toContain("built and released");
    });

    it("that needs root ends at once with what is wrong and what to do", async () => {
      const seen: Seen[] = [];
      stub(seen, "succeeded", { failure_code: "needs_root", failure_file: "" }, ["deploying"]);
      const err = await deployed();
      expect(polls(seen)).toBe(1);
      expect(err).toBeInstanceOf(ZinnectorError);
      expect(err?.message).toContain("has to start as root");
      expect(err?.detail).toContain(CLAIM);
      expect(err?.remedy).toContain("nginxinc/nginx-unprivileged");
      expect(err?.remedy).toContain("USER line");
      expect(out.join("")).not.toContain("released");
    });

    it("that crashes for another reason gets its time, then an error with the reason", async () => {
      const seen: Seen[] = [];
      stub(seen, "succeeded", { failure_code: "missing_env", failure_file: "API_KEY" }, [
        "deploying",
      ]);
      const err = await deployed();
      expect(polls(seen)).toBeGreaterThan(50);
      expect(err?.message).toContain("does not stay running");
      expect(err?.detail).toContain("Reason: missing env (API_KEY)");
      expect(out.join("")).not.toContain("released");
    });

    it("that crashed for another reason and then runs is released", async () => {
      stub([], "succeeded", { failure_code: "missing_env" }, ["deploying", "deploying", "running"]);
      expect(await deployed()).toBeUndefined();
      expect(out.join("")).toContain("built and released");
    });

    it("that gave up is an error at once, also with no known reason", async () => {
      const seen: Seen[] = [];
      stub(seen, "succeeded", {}, ["deploying", "failed"]);
      const err = await deployed();
      expect(polls(seen)).toBe(2);
      expect(err?.message).toContain("does not stay running");
      expect(err?.detail).toMatch(/^Claim the app/);
    });

    it("with nothing known after three minutes is still starting, never released", async () => {
      stub([], "succeeded", {}, ["deploying"]);
      expect(await deployed()).toBeUndefined();
      const text = out.join("");
      expect(text).toContain("still starting");
      expect(text).toContain("https://shop-a1b2c3.zinncontainers.com");
      expect(text).toContain(CLAIM);
      expect(text).not.toContain("released");
    });
  });

  it("a used-up trial allowance says sign up, never 'wait a minute'", async () => {
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "TRIAL_LIMIT",
              message:
                "This network has already started 3 free trial apps today. Sign up free at " +
                "https://app.zinndigital.com/signup to keep deploying, or try again tomorrow.",
            },
          }),
          { status: 429, headers: { "content-type": "application/json", "Retry-After": "0" } },
        ),
    );
    vi.stubGlobal("fetch", f);
    const dir = mkdtempSync(join(tmpdir(), "zinn-trial-"));
    await expect(run(["deploy", dir])).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ZinnectorError &&
        err.message.includes("free trial limit") &&
        // Under npx nothing stays on PATH: the remedy is the launcher's own npx command.
        String(err.remedy).startsWith("npx @zinn-digital/zinn login") &&
        String(err.detail).includes("https://app.zinndigital.com/signup") &&
        !String(err.detail).includes("retried with backoff"),
    );
    // Asked once: the allowance does not reopen in seconds, so there is no retry.
    expect(f).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("--upload with no key says an account is needed, and calls nothing", async () => {
    const seen: Seen[] = [];
    stub(seen);
    const dir = mkdtempSync(join(tmpdir(), "zinn-trial-"));
    await expect(run(["deploy", dir, "--upload"])).rejects.toThrow(/needs an account/);
    expect(seen).toEqual([]);
  });

  it("with a key set it never takes the trial path", async () => {
    const seen: Seen[] = [];
    stub(seen);
    process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
    try {
      const dir = mkdtempSync(join(tmpdir(), "zinn-trial-"));
      await run(["deploy", dir]).catch(() => undefined);
    } finally {
      delete process.env["ZINNECTOR_TOKEN"];
    }
    expect(seen.some((s) => s.url.includes("/v1/public/deploy/trial"))).toBe(false);
    // The client's real retries wait up to 3.4 s, too near the default 5 s.
  }, 30_000);
});
