import { describe, expect, it } from "vitest";
import {
  looksLikeAPipedKey,
  isCollaboratorOnly,
  flattenMe,
  keyOrgSummary,
  keySignInLabel,
} from "./auth.js";
import { buildProgram, isBareInvocation } from "../program.js";

/**
 * The two decisions `zinnector login` and `zinnector whoami` make before they touch a
 * network, as pure functions — because both of them were wrong in a way no test could see
 * until they were pulled out.
 */

const fifo = { isFIFO: () => true, isFile: () => false };
const file = { isFIFO: () => false, isFile: () => true };
const chardev = { isFIFO: () => false, isFile: () => false };

describe("looksLikeAPipedKey", () => {
  it("is true only when bytes are actually being handed to us", () => {
    expect(looksLikeAPipedKey({ isTTY: false }, fifo)).toBe(true); // echo "$KEY" | zinnector login
    expect(looksLikeAPipedKey({ isTTY: false }, file)).toBe(true); // zinnector login < key.txt
  });

  it("is FALSE for every no-terminal case that is not a key", () => {
    // ⛔ These are the cases `!process.stdin.isTTY` got wrong: a CI step, a cron job, an ssh
    // command, `stdin=DEVNULL`. Each was sent to the API-key path and refused, when the
    // device flow is the thing that works without a terminal.
    expect(looksLikeAPipedKey({ isTTY: false }, chardev)).toBe(false); // /dev/null
    expect(looksLikeAPipedKey({ isTTY: false }, null)).toBe(false); // nothing to stat
  });

  it("is false at a terminal, whatever the stat says", () => {
    // The interactive case: a person at a prompt gets the browser flow, never a paste prompt
    // they did not ask for.
    expect(looksLikeAPipedKey({ isTTY: true }, fifo)).toBe(false);
    expect(looksLikeAPipedKey({ isTTY: true }, chardev)).toBe(false);
  });
});

describe("flattenMe", () => {
  it("reads the shape /v1/me actually returns, not a flat one", () => {
    const me = flattenMe({
      user: { id: "u1", email: "dev@example.com", name: "Dev", locale: "en" },
      memberships: [{ org_id: "o1", role: "site_collaborator" }],
      capabilities: {},
    });
    expect(me.email).toBe("dev@example.com");
    expect(me.memberships).toHaveLength(1);
  });

  it("survives an empty body rather than throwing", () => {
    expect(flattenMe({}).email).toBeUndefined();
    expect(flattenMe({}).memberships).toEqual([]);
  });
});

describe("isCollaboratorOnly", () => {
  it("is true only when EVERY membership is the narrowing role", () => {
    expect(isCollaboratorOnly([{ role: "site_collaborator" }])).toBe(true);
    expect(isCollaboratorOnly([{ role: "site_collaborator" }, { role: "owner" }])).toBe(false);
    expect(isCollaboratorOnly([{ role: "owner" }])).toBe(false);
  });

  it("is FALSE for no memberships at all — the direction that would mislabel every API key", () => {
    // `every()` over an empty array is true, so this case is asserted rather than assumed:
    // the engine's own `is_restricted_principal` carries the identical guard for the identical
    // reason, and getting it wrong here would tell an owner they are a collaborator.
    expect(isCollaboratorOnly([])).toBe(false);
  });
});

describe("keyOrgSummary (whoami for an API key)", () => {
  const rows = [
    { id: "o1", name: "Reseller" },
    { id: "o2", name: "Client A" },
    { id: "o3", name: "Client B" },
  ];

  it("names the key's OWN org, not a count of the subtree it can see", () => {
    expect(keyOrgSummary("o2", rows)).toEqual({ org_id: "o2", org_name: "Client A" });
  });

  it("falls back to the id when the own org is not in the listing", () => {
    expect(keyOrgSummary("o9", null)).toEqual({ org_id: "o9", org_name: "o9" });
  });

  it("counts, never guesses, when the key's own org is unknown", () => {
    expect(keyOrgSummary(undefined, rows).org_name).toBe("3 organisations in scope");
    expect(keyOrgSummary(undefined, [{ id: "o1", name: "Reseller" }]).org_id).toBe("o1");
  });
});

describe("help banner", () => {
  const BANNER = "Zinnector — the Zinn Digital developer CLI";

  it("shows on the top-level help only, not above every subcommand's usage", () => {
    const program = buildProgram();
    let root = "";
    let login = "";
    program.configureOutput({ writeOut: (s) => (root += s) });
    program.outputHelp();
    const sub = program.commands.find((c) => c.name() === "login");
    expect(sub).toBeDefined();
    sub?.configureOutput({ writeOut: (s) => (login += s) });
    sub?.outputHelp();
    expect(root).toContain(BANNER);
    expect(login).toContain("Usage: zinnector login");
    expect(login).not.toContain(BANNER);
  });
});

describe("bare zinnector (winget validation launches it with no arguments)", () => {
  it("is bare only with nothing after the script", () => {
    expect(isBareInvocation(["node", "zinnector"])).toBe(true);
    expect(isBareInvocation(["node", "zinnector", "--help"])).toBe(false);
    expect(isBareInvocation(["node", "zinnector", "sites"])).toBe(false);
  });
});

describe("keySignInLabel", () => {
  it("names the key's own organisation", () => {
    const rows = [
      { id: "a", name: "Reseller" },
      { id: "b", name: "Client" },
    ];
    expect(keySignInLabel("b", rows)).toBe("Client");
  });

  it("never says 0 organisations", () => {
    expect(keySignInLabel("a", [])).toBe("a"); // may not list, but knows its own
    expect(keySignInLabel("a", null)).toBe("a");
    expect(keySignInLabel(undefined, [])).toBeUndefined();
    expect(keySignInLabel(undefined, null)).toBeUndefined();
  });

  it("counts them when the key's own cannot be read", () => {
    expect(keySignInLabel(undefined, [{ id: "a" }, { id: "b" }])).toBe("2 organisations in scope");
  });
});
