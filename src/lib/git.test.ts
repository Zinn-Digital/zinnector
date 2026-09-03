import { describe, it, expect } from "vitest";
import { parseRemote } from "./git.js";

describe("parseRemote", () => {
  it("reads an https GitHub remote", () => {
    expect(parseRemote("https://github.com/acme/site.git")).toEqual({
      provider: "github",
      owner: "acme",
      repo: "site",
    });
  });

  it("reads an ssh GitHub remote", () => {
    expect(parseRemote("git@github.com:acme/site.git")).toEqual({
      provider: "github",
      owner: "acme",
      repo: "site",
    });
  });

  it("reads a GitLab remote", () => {
    expect(parseRemote("https://gitlab.com/acme/site")?.provider).toBe("gitlab");
  });

  it("takes the last path segment for a nested GitLab namespace", () => {
    const r = parseRemote("git@gitlab.com:acme/team/site.git");
    expect(r?.repo).toBe("site");
  });

  it("returns a null PROVIDER, not null, for a self-hosted host", () => {
    // The owner/repo are still usable; only the provider is unknown, and the
    // caller asks for --provider rather than guessing.
    const r = parseRemote("git@git.example.com:acme/site.git");
    expect(r?.owner).toBe("acme");
    expect(r?.provider).toBeNull();
  });

  it("returns null when the shape is not a remote at all", () => {
    expect(parseRemote("not a url")).toBeNull();
    expect(parseRemote("")).toBeNull();
  });
});
