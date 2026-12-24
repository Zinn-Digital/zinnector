import { describe, expect, it } from "vitest";

import {
  appName,
  blockingChanges,
  buildFinished,
  cloneUrl,
  devPlan,
  dotenv,
  missingSecrets,
} from "./core.js";

describe("cloneUrl — what the build can clone", () => {
  it("keeps a public https remote and normalises .git", () => {
    expect(cloneUrl("https://github.com/me/app")).toBe("https://github.com/me/app.git");
    expect(cloneUrl("https://GitHub.com/me/app.git")).toBe("https://github.com/me/app.git");
  });

  it("rewrites an ssh remote to its https twin", () => {
    expect(cloneUrl("git@github.com:me/app.git")).toBe("https://github.com/me/app.git");
    expect(cloneUrl("ssh://git@gitlab.com/group/app.git")).toBe("https://gitlab.com/group/app.git");
  });

  it("refuses a remote carrying credentials, so the token never leaves the machine", () => {
    expect(cloneUrl("https://me:ghp_secret@github.com/me/app.git")).toBeNull();
  });

  it("refuses what the build cannot clone", () => {
    expect(cloneUrl("http://github.com/me/app.git")).toBeNull();
    expect(cloneUrl("/srv/git/app.git")).toBeNull();
    expect(cloneUrl("")).toBeNull();
  });
});

describe("appName", () => {
  it("derives an API-safe name from the directory", () => {
    expect(appName("/home/me/My AI App/")).toBe("my-ai-app");
    expect(appName("C:\\work\\shop_v2")).toBe("shop-v2");
    expect(appName("/")).toBe("my-app");
    expect(appName("x".repeat(100)).length).toBe(80);
  });
});

describe("dotenv", () => {
  it("writes sorted, quoted lines that read back as the value", () => {
    expect(dotenv({ B: "two words", A: 'q"uote' })).toBe('A="q\\"uote"\nB="two words"\n');
    expect(dotenv({})).toBe("");
  });
});

describe("missingSecrets", () => {
  it("names the live secrets this shell lacks, never the ones it has", () => {
    expect(missingSecrets(["OPENAI_API_KEY", "DB_URL"], { DB_URL: "x" })).toEqual([
      "OPENAI_API_KEY",
    ]);
    expect(missingSecrets(["A"], { A: "" })).toEqual(["A"]);
  });
});

describe("devPlan", () => {
  const base = { hasDockerfile: false, packageScripts: null, port: 3000 };
  it("an explicit command wins", () => {
    expect(devPlan({ ...base, command: "python app.py", hasDockerfile: true })).toEqual({
      kind: "command",
      command: "python app.py",
    });
  });
  it("prefers npm run dev, then start, then the Dockerfile", () => {
    expect(devPlan({ ...base, packageScripts: { dev: "vite", start: "node ." } })).toEqual({
      kind: "npm",
      script: "dev",
    });
    expect(devPlan({ ...base, packageScripts: { start: "node ." } })).toEqual({
      kind: "npm",
      script: "start",
    });
    expect(devPlan({ ...base, packageScripts: {}, hasDockerfile: true })).toEqual({
      kind: "docker",
      port: 3000,
    });
    expect(devPlan(base)).toEqual({ kind: "none" });
  });
});

describe("buildFinished", () => {
  it("only succeeded and failed are final", () => {
    expect(["queued", "building"].map(buildFinished)).toEqual([false, false]);
    expect(["succeeded", "failed"].map(buildFinished)).toEqual([true, true]);
  });
});

describe("blockingChanges — what stops a deploy", () => {
  it("ignores the .zinn link this CLI writes, keeps real source changes", () => {
    expect(blockingChanges(["?? .zinn/", "?? .zinn/app.json", " M .zinn/app.json"])).toEqual([]);
    expect(blockingChanges([" M server.js", "?? .zinn/", "?? .zinnrc"])).toEqual([
      " M server.js",
      "?? .zinnrc",
    ]);
  });
});
