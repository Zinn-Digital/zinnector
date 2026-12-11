import { describe, it, expect } from "vitest";
import { buildProgram } from "../program.js";
import { pickMailService } from "./estate.js";
import { ZinnectorError } from "../lib/errors.js";

describe("servers and mailboxes commands (P4-171)", () => {
  it("are registered on the program", () => {
    const top = buildProgram().commands;
    const sub = (parent: string) =>
      top.find((c) => c.name() === parent)?.commands.map((c) => c.name()) ?? [];
    expect(sub("sites")).toContain("servers");
    expect(sub("mail")).toContain("boxes");
  });

  it("finds a mail service by domain, ignoring case and spaces", () => {
    const hit = pickMailService([{ id: "a", fqdn: "Example.com" }], " example.COM ");
    expect(hit.id).toBe("a");
  });

  it("names the domains that do exist when there is no match", () => {
    expect(() => pickMailService([{ id: "a", fqdn: "one.com" }], "two.com")).toThrow(
      ZinnectorError,
    );
    try {
      pickMailService([{ id: "a", fqdn: "one.com" }], "two.com");
    } catch (e) {
      expect((e as ZinnectorError).detail).toContain("one.com");
    }
  });
});
