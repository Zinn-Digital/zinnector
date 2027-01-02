import { describe, it, expect, vi, afterEach } from "vitest";
import { buildProgram } from "../program.js";
import {
  buildDone,
  failedSince,
  liveChange,
  liveUrl,
  parsePairs,
  pickApp,
  previousRelease,
  stillRolling,
  waitForRunning,
  type ContainerApp,
} from "./apps.js";
import { ZinnectorError } from "../lib/errors.js";
import type { ZinnApi } from "../lib/api.js";

const app = (over: Partial<ContainerApp> = {}): ContainerApp => ({
  id: "01a00023-0000-7000-8000-000000000023",
  name: "My App",
  slug: "my-app-dc04af",
  status: "running",
  plan: "ctr_free",
  host: "my-app-dc04af.zinndeploy.app",
  custom_domains: [],
  ...over,
});

describe("zinnector apps (Zinn Deploy container apps, ZINNECTOR-AUDIT r1)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("registers every subcommand", () => {
    const apps = buildProgram().commands.find((c) => c.name() === "apps");
    const sub = apps?.commands.map((c) => c.name()) ?? [];
    for (const name of [
      "list",
      "create",
      "status",
      "deploy",
      "builds",
      "releases",
      "rollback",
      "restart",
      "stop",
      "start",
      "logs",
      "env",
      "domains",
      "previews",
      "diagnose",
      "usage",
      "live",
      "delete",
    ]) {
      expect(sub).toContain(name);
    }
  });

  it("changes one thing about live updates at a time", () => {
    expect(liveChange({})).toBeNull();
    expect(liveChange({ send: "orders" })).toBeNull();
    expect(liveChange({ on: true })).toEqual({ enabled: true });
    expect(liveChange({ off: true })).toEqual({ enabled: false });
    expect(liveChange({ newKey: true })).toEqual({ new_key: true });
    expect(() => liveChange({ on: true, send: "orders" })).toThrow(ZinnectorError);
  });

  it("finds an app by name, host, custom domain or id, ignoring case and scheme", () => {
    const rows = [
      app(),
      app({
        id: "b",
        name: "other",
        host: "o.zinndeploy.app",
        custom_domains: ["Shop.Example.com"],
      }),
    ];
    expect(pickApp(rows, "my app").id).toBe(rows[0]?.id);
    expect(pickApp(rows, "https://my-app-dc04af.zinndeploy.app/x").id).toBe(rows[0]?.id);
    expect(pickApp(rows, "shop.example.com").id).toBe("b");
    expect(pickApp(rows, "b").id).toBe("b");
  });

  it("names the apps that do exist when there is no match", () => {
    try {
      pickApp([app()], "nope");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ZinnectorError);
      expect((e as ZinnectorError).detail).toContain("My App");
    }
  });

  it("reads KEY=value pairs, keeping an = inside the value", () => {
    expect(parsePairs(["A=1", "URL=postgres://u:p@h/db?x=y"])).toEqual({
      A: "1",
      URL: "postgres://u:p@h/db?x=y",
    });
    expect(() => parsePairs(["NOEQUALS"])).toThrow(ZinnectorError);
    expect(() => parsePairs(["=v"])).toThrow(ZinnectorError);
  });

  it("prefers the custom domain for the live address", () => {
    expect(liveUrl(app())).toBe("https://my-app-dc04af.zinndeploy.app");
    const custom_domains = ["shop.example.com"];
    expect(liveUrl(app({ custom_domains, https_domains: custom_domains }))).toBe(
      "https://shop.example.com",
    );
    // No certificate yet: the domain would open a browser warning.
    expect(liveUrl(app({ custom_domains, https_domains: [] }))).toBe(liveUrl(app()));
    expect(liveUrl({ host: "" })).toBe("");
  });

  it("waits until a NEW release is live, not just while the status reads deploying", () => {
    // the first poll can land before the engine flips the app to `deploying`
    expect(stillRolling(app({ status: "running", current_release: 4 }), 4)).toBe(true);
    expect(stillRolling(app({ status: "running", current_release: 5 }), 4)).toBe(false);
    expect(stillRolling(app({ status: "deploying", current_release: 5 }), 4)).toBe(true);
    expect(stillRolling(app({ status: "failed", current_release: 4 }), 4)).toBe(false);
    expect(stillRolling(app({ status: "running", current_release: 4 }))).toBe(false);
  });

  describe("a new release that fails while the older one keeps serving", () => {
    const rel = (number: number, status: string, detail = "") => ({
      number,
      status,
      detail,
      image: "x@sha256:0",
    });
    const fakeApi = (row: ContainerApp, releases: unknown[]) =>
      ({
        get: vi.fn(async (p: string) => (p.endsWith("/releases") ? { results: releases } : row)),
      }) as unknown as ZinnApi;
    afterEach(() => {
      process.exitCode = undefined;
      vi.useRealTimers();
    });

    it("ends with exit code 1 at once, never waits to the limit", async () => {
      const row = app({ status: "running", current_release: 4 });
      const api = fakeApi(row, [rel(5, "failed", "exit 1"), rel(4, "live")]);
      await waitForRunning(api, row.id, 10, 4, 4);
      expect(process.exitCode).toBe(1);
    });

    it("does not blame an older failed release for this deploy", async () => {
      expect(failedSince([rel(5, "failed"), rel(4, "live")], 5)).toBeUndefined();
      expect(failedSince([rel(6, "pending"), rel(5, "failed")], 4)).toBeUndefined();
      expect(failedSince([rel(6, "failed"), rel(5, "failed")], 5)?.number).toBe(6);
    });

    it("a release that is not live at the time limit is an error too", async () => {
      vi.useFakeTimers();
      const row = app({ status: "running", current_release: 4 });
      const done = waitForRunning(fakeApi(row, [rel(5, "pending")]), row.id, 1, 4, 4);
      await vi.advanceTimersByTimeAsync(70_000);
      await done;
      expect(process.exitCode).toBe(1);
    });

    it("a release that comes live leaves the exit code alone", async () => {
      const row = app({ status: "running", current_release: 5 });
      await waitForRunning(fakeApi(row, []), row.id, 1, 4, 4);
      expect(process.exitCode).toBeUndefined();
    });

    /** An app whose newest release (r5) answers `outcomes`, one after the other. */
    const deathApi = (row: ContainerApp, outcomes: unknown[]) => {
      let i = 0;
      return {
        get: vi.fn(async (p: string) => {
          if (p.endsWith("/releases")) return { results: [rel(5, "pending"), rel(4, "live")] };
          if (!p.endsWith("/releases/5")) return row;
          const next = outcomes[Math.min(i++, outcomes.length - 1)];
          if (next instanceof Error) throw next;
          return next;
        }),
      } as unknown as ZinnApi;
    };
    const dead = (final = false) => ({
      release: 5,
      outcome: "died",
      final,
      crash: { reason: "The app stopped with exit code 1." },
      fix: [{ do: "Set the missing variable", how: "zinnector apps env" }],
      pods: [{ ready: false, text: "boot\nKeyError: 'API_URL'" }],
    });
    const rolling = () => app({ status: "deploying", current_release: 4 });
    /** Runs the wait and says after how many seconds it ended, and what it printed. */
    const run = async (api: ZinnApi, minutes: number) => {
      vi.useFakeTimers();
      const out: string[] = [];
      const keep = (s: unknown) => {
        out.push(String(s));
        return true;
      };
      const spies = [
        vi.spyOn(process.stderr, "write").mockImplementation(keep),
        vi.spyOn(process.stdout, "write").mockImplementation(keep),
        vi.spyOn(console, "log").mockImplementation(keep),
        vi.spyOn(console, "error").mockImplementation(keep),
      ];
      const from = Date.now();
      let took = -1;
      const done = waitForRunning(api, rolling().id, minutes, 4, 4).then(() => {
        took = (Date.now() - from) / 1000;
      });
      await vi.advanceTimersByTimeAsync(minutes * 60_000 + 10_000);
      await done;
      spies.forEach((s) => s.mockRestore());
      return { took, text: out.join("\n") };
    };

    it("an app that keeps dying ends the wait early, with the reason and its last lines", async () => {
      const { took, text } = await run(deathApi(rolling(), [dead()]), 10);
      expect(process.exitCode).toBe(1);
      expect(took).toBeGreaterThanOrEqual(30);
      expect(took).toBeLessThan(60);
      expect(text).toContain("release r5 did not start");
      expect(text).toContain("exit code 1");
      expect(text).toContain("Set the missing variable");
      expect(text).toContain("KeyError: 'API_URL'");
      expect(text).toContain("r4 still serves");
    });

    it("a death that is final ends it at once; one that recovers does not end it", async () => {
      expect((await run(deathApi(rolling(), [dead(true)]), 10)).took).toBeLessThan(20);
      const starting = { release: 5, outcome: "starting", final: false };
      const { took, text } = await run(deathApi(rolling(), [dead(), dead(), starting]), 2);
      expect(took).toBeGreaterThanOrEqual(120);
      expect(text).not.toContain("KeyError");
    });

    it("an engine that cannot answer changes nothing: the wait runs to its limit", async () => {
      const { took } = await run(deathApi(rolling(), [new Error("404")]), 1);
      expect(took).toBeGreaterThanOrEqual(60);
      expect(process.exitCode).toBe(1);
    });

    it("rolls back to the newest older release that really ran", () => {
      const rows = [
        rel(6, "failed"),
        rel(5, "live"),
        rel(4, "superseded", "superseded before it ran"),
        rel(3, "failed"),
        rel(2, "superseded"),
      ];
      expect(previousRelease(rows, 5)?.number).toBe(2);
      expect(previousRelease(rows, 2)).toBeUndefined();
    });
  });

  it("treats only succeeded and failed as a finished build", () => {
    expect(buildDone("succeeded")).toBe(true);
    expect(buildDone("failed")).toBe(true);
    expect(buildDone("queued")).toBe(false);
    expect(buildDone("building")).toBe(false);
  });

  it("names the organisation on the list call (an unnamed multi-org key reads [])", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        calls.push(u);
        const body = u.includes("/v1/api-keys/current")
          ? { org_id: "01a00022-0000-7000-8000-000000000022" }
          : { results: [app()], plans: [] };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await buildProgram().parseAsync(["node", "zinnector", "apps", "list", "--json"]);
    } finally {
      write.mockRestore();
      delete process.env["ZINNECTOR_TOKEN"];
    }
    const list = calls.find((u) => /\/v1\/containers\?/.test(u));
    expect(list).toBeDefined();
    expect(new URL(list ?? "").searchParams.get("org_id")).toBe(
      "01a00022-0000-7000-8000-000000000022",
    );
  });

  describe("stop and start", () => {
    /** Run one command against an app row; returns the POSTed paths and the printed text. */
    const run = async (row: Partial<ContainerApp>, ...args: string[]) => {
      const posted: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
          const u = new URL(String(url));
          if (init?.method === "POST") posted.push(u.pathname);
          const body = u.pathname.endsWith("/api-keys/current")
            ? { org_id: "01a00022-0000-7000-8000-000000000022" }
            : u.pathname.endsWith("/v1/containers")
              ? { results: [app(row)], plans: [] }
              : app(row);
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      );
      process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
      let said = "";
      const keep = (s: unknown) => ((said += String(s)), true);
      const spies = [
        vi.spyOn(process.stdout, "write").mockImplementation(keep),
        vi.spyOn(process.stderr, "write").mockImplementation(keep),
        vi.spyOn(console, "log").mockImplementation((...a) => void keep(a.join(" "))),
        vi.spyOn(console, "error").mockImplementation((...a) => void keep(a.join(" "))),
      ];
      try {
        await buildProgram().parseAsync(["node", "zinnector", "apps", ...args]);
      } finally {
        spies.forEach((s) => s.mockRestore());
        delete process.env["ZINNECTOR_TOKEN"];
      }
      return { posted, said };
    };
    const ID = app().id;

    it("stop asks the engine to stop this app and names the way back", async () => {
      const { posted, said } = await run({}, "stop", "My App", "--yes");
      expect(posted).toEqual([`/v1/containers/${ID}/stop`]);
      expect(said).toContain("zinnector apps start My App");
    });

    it("stop never goes ahead unasked: without a person it needs --yes", async () => {
      await expect(run({}, "stop", "My App")).rejects.toThrow("--yes");
      expect(vi.mocked(fetch).mock.calls.some(([, i]) => i?.method === "POST")).toBe(false);
    });

    it("stop on a stopped app sends nothing", async () => {
      const row = { status: "suspended", stopped_at: "2026-12-31T10:00:00Z" };
      const { posted, said } = await run(row, "stop", "My App", "--yes");
      expect(posted).toEqual([]);
      expect(said).toContain("stopped already");
    });

    it.each([
      [{ status: "suspended", stopped_at: "2026-12-31T10:00:00Z" }, "starting"],
      [{ status: "sleeping", sleep: { stopped_after_failure: true } }, "starting"],
      [{}, "was not stopped"],
    ])("start always asks the engine and says what it changed (%j)", async (row, words) => {
      const { posted, said } = await run(row, "start", "My App");
      expect(posted).toEqual([`/v1/containers/${ID}/start`]);
      expect(said).toContain(words);
    });
  });

  it("domains add prints the domain target, never the app's proxied address", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        const one = app({ domain_target: "my-app-dc04af.edge.zinndeploy.app" });
        const body = u.includes("/v1/api-keys/current")
          ? { org_id: "01a00022-0000-7000-8000-000000000022" }
          : /\/v1\/containers\?/.test(u)
            ? { results: [one], plans: [] }
            : one;
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
    let out = "";
    const grab = (chunk: unknown): boolean => {
      out += String(chunk);
      return true;
    };
    const so = vi.spyOn(process.stdout, "write").mockImplementation(grab);
    const se = vi.spyOn(process.stderr, "write").mockImplementation(grab);
    const cl = vi.spyOn(console, "log").mockImplementation((m) => void grab(m));
    const ce = vi.spyOn(console, "error").mockImplementation((m) => void grab(m));
    try {
      await buildProgram().parseAsync([
        "node",
        "zinnector",
        "apps",
        "domains",
        "add",
        "my-app-dc04af",
        "shop.example.com",
      ]);
    } finally {
      for (const s of [so, se, cl, ce]) s.mockRestore();
      delete process.env["ZINNECTOR_TOKEN"];
    }
    expect(out).toContain(
      "point a CNAME for shop.example.com at my-app-dc04af.edge.zinndeploy.app",
    );
  });
});
