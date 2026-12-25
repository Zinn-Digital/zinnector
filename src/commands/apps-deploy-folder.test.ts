import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { buildProgram } from "../program.js";
import { uploadHeaders } from "../lib/upload.js";

const APP = "01a00023-0000-7000-8000-000000000023";
const UPLOAD = "4f7c1a52-0c3e-4f57-9a43-2f6a2b0e9d11";

interface Seen {
  method: string;
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
}

function stub(seen: Seen[]): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const body =
        init?.body instanceof Uint8Array
          ? init.body
          : init?.body
            ? JSON.parse(String(init.body))
            : undefined;
      seen.push({ method, url: u, body, headers: init?.headers as Record<string, string> });
      const json = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (u.startsWith("https://store.example/")) return new Response("", { status: 200 });
      if (u.includes("/v1/api-keys/current"))
        return json({ org_id: "01a00022-0000-7000-8000-000000000022" });
      if (u.includes("/uploads"))
        return json(
          {
            upload_id: UPLOAD,
            upload_url: "https://store.example/put?sig=x",
            method: "PUT",
            headers: { "Content-Type": "application/gzip", "Content-Length": "999" },
            expires_at: "",
            max_bytes: 104857600,
          },
          201,
        );
      if (u.includes("/builds")) return json({ id: "b1", number: 7, status: "queued" }, 202);
      if (/\/v1\/containers\?/.test(u))
        return json({
          results: [{ id: APP, name: "shop", slug: "shop-1", status: "running" }],
          plans: [],
        });
      return json({ id: APP, name: "shop", status: "running" });
    }),
  );
}

async function run(args: string[]): Promise<void> {
  process.env["ZINNECTOR_TOKEN"] = "zdk_live_unit_test_key";
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await buildProgram().parseAsync(["node", "zinnector", ...args]);
  } finally {
    write.mockRestore();
    err.mockRestore();
    delete process.env["ZINNECTOR_TOKEN"];
  }
}

describe("zinnector apps deploy . (a local folder, no git — owner idea 1)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uploads the packed folder to the grant, builds the upload, and links the folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shop-"));
    writeFileSync(join(dir, "index.html"), "<h1>shop</h1>");
    writeFileSync(join(dir, ".env"), "TOKEN=secret");
    const seen: Seen[] = [];
    stub(seen);
    await run(["apps", "deploy", dir, "--app", "shop", "--no-wait", "--json"]);
    const grant = seen.find((s) => s.url.endsWith(`/v1/containers/${APP}/uploads`));
    const put = seen.find((s) => s.url.startsWith("https://store.example/"));
    const build = seen.find((s) => s.url.endsWith(`/v1/containers/${APP}/builds`));
    expect(put?.method).toBe("PUT");
    const bytes = put?.body as Uint8Array;
    // The size asked for is the size sent: the store refuses any other body.
    expect((grant?.body as { size: number }).size).toBe(bytes.length);
    expect(put?.headers?.["Content-Type"]).toBe("application/gzip");
    const tar = gunzipSync(bytes).toString("latin1");
    expect(tar).toContain("index.html");
    expect(tar).not.toContain("TOKEN=secret");
    expect(build?.body).toMatchObject({ upload_id: UPLOAD, deploy: true });
    expect(build?.body).not.toHaveProperty("git_url");
    expect(JSON.parse(readFileSync(join(dir, ".zinn", "app.json"), "utf8")).app_id).toBe(APP);
  });

  it("a name that is not a folder, with no --git or --image, says how to deploy", async () => {
    const seen: Seen[] = [];
    stub(seen);
    await expect(run(["apps", "deploy", "no-such-folder-xyz"])).rejects.toMatchObject({
      message: expect.stringContaining("not a folder"),
    });
    expect(seen).toHaveLength(0);
    expect(existsSync("no-such-folder-xyz")).toBe(false);
  });

  it("drops the signed length from the PUT headers (fetch sets it from the body)", () => {
    expect(
      uploadHeaders({ headers: { "Content-Length": "5", "Content-Type": "application/gzip" } }),
    ).toEqual({
      "Content-Type": "application/gzip",
    });
  });
});
