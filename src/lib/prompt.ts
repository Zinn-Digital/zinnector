import { createInterface } from "node:readline";
import { pc } from "./ui.js";
import { ZinnectorError } from "./errors.js";

/**
 * Terminal input.
 *
 * ⛔ `secret()` is the only way a credential enters this program. It never
 * reads `process.argv`, because a secret in argv is a secret in the shell's
 * history and in every process listing on the box — the specific mistake that
 * leaked a Vault root token on this estate (CLAUDE.md §7b). When stdin is a
 * pipe it reads the pipe instead, so CI can do `echo "$KEY" | zinnector login`
 * without the key ever appearing on a command line either.
 */

/** Control bytes, spelled rather than embedded, so the source stays printable. */
const ETX = String.fromCharCode(3); // Ctrl-C
const EOT = String.fromCharCode(4); // Ctrl-D
const BS = String.fromCharCode(8);
const DEL = String.fromCharCode(127);

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** Read a secret without echoing it. Falls back to reading piped stdin. */
export async function secret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const piped = await readAllStdin();
    const value = piped.trim();
    if (!value) {
      throw new ZinnectorError({
        message: "no API key was supplied",
        detail: "stdin is not a terminal and nothing was piped in, so there was nothing to read.",
        remedy: 'echo "$ZINN_API_KEY" | zinnector login',
      });
    }
    return value;
  }

  process.stderr.write(`  ${pc.bold(label)} `);
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw ?? false;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return await new Promise<string>((resolveSecret, rejectSecret) => {
    let buf = "";
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\n" || c === "\r" || c === EOT) {
          cleanup();
          process.stderr.write("\n");
          resolveSecret(buf);
          return;
        }
        if (c === ETX) {
          cleanup();
          process.stderr.write("\n");
          rejectSecret(new ZinnectorError({ message: "cancelled", remedy: "zinnector login" }));
          return;
        }
        if (c === DEL || c === BS) {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            process.stderr.write(`${BS} ${BS}`);
          }
          continue;
        }
        if (c >= " ") {
          buf += c;
          process.stderr.write("•");
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** Read a plain line. */
export async function ask(label: string, fallback = ""): Promise<string> {
  if (!isInteractive()) return fallback;
  process.stderr.write(`  ${pc.bold(label)}${fallback ? pc.dim(` (${fallback})`) : ""} `);
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const line = await new Promise<string>((r) => rl.once("line", r));
  rl.close();
  return line.trim() || fallback;
}

/** Yes/no. Non-interactive shells take `fallback` rather than hanging. */
export async function confirm(question: string, fallback = true): Promise<boolean> {
  if (!isInteractive()) return fallback;
  process.stderr.write(`  ${pc.bold(question)} ${pc.dim(fallback ? "[Y/n]" : "[y/N]")} `);
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const line = await new Promise<string>((r) => rl.once("line", r));
  rl.close();
  const a = line.trim().toLowerCase();
  if (a === "") return fallback;
  return a === "y" || a === "yes";
}

function readAllStdin(): Promise<string> {
  return new Promise((resolveInput) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (data += d));
    process.stdin.on("end", () => resolveInput(data));
    process.stdin.resume();
  });
}
