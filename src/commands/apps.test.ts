import { describe, it, expect, vi, afterEach } from "vitest";
import { buildProgram } from "../program.js";
import {
  buildDone,
  liveUrl,
  parsePairs,
  pickApp,
  stillRolling,
  type ContainerApp,
} from "./apps.js";
import { ZinnectorError } from "../lib/errors.js";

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
      "logs",
      "env",
      "domains",
      "previews",
      "diagnose",
      "usage",
      "delete",
    ]) {
      expect(sub).toContain(name);
    }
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
