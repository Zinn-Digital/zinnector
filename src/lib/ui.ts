import pc from "picocolors";
import { ZinnectorError, ApiError } from "./errors.js";

/**
 * Terminal presentation.
 *
 * Two rules hold everywhere in this file:
 *
 *   1. Colour is decoration, never information. Every state shown with a colour
 *      is also shown with a symbol and a word, so the output survives
 *      `NO_COLOR`, a pipe, a CI log and a colour-blind reader unchanged.
 *   2. Nothing here writes to stdout except `data()`. Human chatter goes to
 *      stderr, so `zinnector sites --json | jq` is never polluted by a spinner
 *      or a heading. This is what makes the CLI scriptable.
 */

const isTTY = Boolean(process.stderr.isTTY);
export const useColor = isTTY && !process.env["NO_COLOR"] && process.env["TERM"] !== "dumb";

if (!useColor) pc.createColors(false);

export const sym = {
  ok: "✔",
  fail: "✖",
  warn: "⚠",
  info: "●",
  arrow: "→",
  bullet: "•",
  dot: "·",
} as const;

/** Machine output. The ONLY thing that reaches stdout. */
export function data(s: string): void {
  process.stdout.write(s.endsWith("\n") ? s : s + "\n");
}

/** Human output. Always stderr. */
function say(s = ""): void {
  process.stderr.write(s + "\n");
}

export const log = {
  plain: say,
  ok: (s: string) => say(`${pc.green(sym.ok)} ${s}`),
  fail: (s: string) => say(`${pc.red(sym.fail)} ${s}`),
  warn: (s: string) => say(`${pc.yellow(sym.warn)} ${s}`),
  info: (s: string) => say(`${pc.cyan(sym.info)} ${s}`),
  step: (s: string) => say(`${pc.dim(sym.arrow)} ${s}`),
  dim: (s: string) => say(pc.dim(s)),
  blank: () => say(""),
};

/** A heading with a rule under it, used at the top of a command's output. */
export function heading(title: string, subtitle?: string): void {
  say("");
  say(pc.bold(title) + (subtitle ? pc.dim(`  ${sym.dot}  ${subtitle}`) : ""));
  say(pc.dim("─".repeat(Math.min(72, title.length + (subtitle?.length ?? 0) + 6))));
}

/** Length ignoring ANSI escapes, so coloured cells still align. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
function visibleLength(s: string): number {
  return s.replace(ANSI, "").length;
}

/**
 * A left-aligned table. Widths come from the content, so nothing is truncated
 * into a lie — a hostname that does not fit makes the column wider rather than
 * being cut down to something that reads as a different hostname.
 */
export function table(rows: string[][], opts: { head?: string[] } = {}): void {
  const all = opts.head ? [opts.head, ...rows] : rows;
  if (all.length === 0) return;
  const cols = Math.max(...all.map((r) => r.length));
  const width: number[] = [];
  for (let c = 0; c < cols; c++) {
    width[c] = Math.max(...all.map((r) => visibleLength(r[c] ?? "")));
  }
  const render = (r: string[]) => {
    const line = r
      .map((cell, c) =>
        c === cols - 1 ? cell : cell + " ".repeat((width[c] ?? 0) - visibleLength(cell)),
      )
      .join("   ")
      .trimEnd();
    say(line);
  };
  if (opts.head) render(opts.head.map((h) => pc.dim(h)));
  for (const r of rows) render(r);
}

/**
 * A spinner that degrades to a single line when stderr is not a TTY.
 *
 * It must never be the only record of what happened: `succeed`/`fail` print a
 * final line either way. A progress indicator that erases itself leaves a CI
 * log with no evidence the step ran at all.
 */
export function spinner(text: string) {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  let current = text;
  let timer: NodeJS.Timeout | undefined;
  let lastSaid = Date.now();

  if (isTTY) {
    timer = setInterval(() => {
      const f = frames[i++ % frames.length] ?? "";
      process.stderr.write(`\r${pc.cyan(f)} ${current}${" ".repeat(8)}`);
    }, 80);
    timer.unref?.();
  } else {
    say(`${sym.arrow} ${text}`);
  }

  const clear = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
      process.stderr.write("\r" + " ".repeat(current.length + 12) + "\r");
    }
  };

  return {
    update(next: string) {
      if (next === current) return;
      current = next;
      // ⛔ W43-81: without a terminal every update became its own line, so a 36 MB download
      // piped to a CI log printed "→ downloading 35.8 MB of 35.8 MB" dozens of times over. A
      // log is read, not watched: at most one line per five seconds, and never a repeat.
      if (!isTTY && Date.now() - lastSaid >= 5_000) {
        lastSaid = Date.now();
        say(`${sym.arrow} ${next}`);
      }
    },
    succeed(msg?: string) {
      clear();
      log.ok(msg ?? current);
    },
    fail(msg?: string) {
      clear();
      log.fail(msg ?? current);
    },
    stop(msg?: string) {
      clear();
      if (msg) log.step(msg);
    },
  };
}

export type Spinner = ReturnType<typeof spinner>;

/** Format MB figures the way a person reads them. */
export function mb(v: number | null | undefined): string {
  if (v === null || v === undefined) return pc.dim("—");
  if (v >= 1024) return `${(v / 1024).toFixed(1)} GB`;
  return `${Math.round(v)} MB`;
}

/** A byte count in the largest unit that keeps it readable — `18 KB`, not `0 MB`. */
export function bytes(v: number | null | undefined): string {
  if (v === null || v === undefined) return pc.dim("—");
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = v;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${i === 0 || n >= 10 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** `null` renders as an em dash, never as `0`, `null` or an epoch. */
export function orDash(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === "") return pc.dim("—");
  return String(v);
}

export function wrap(s: string, width: number): string[] {
  const out: string[] = [];
  for (const para of s.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && line.length + word.length + 1 > width) {
        out.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    out.push(line);
  }
  return out;
}

/** Render a terminal failure and return the exit code to use. */
export function renderError(err: unknown): number {
  say("");
  if (err instanceof ZinnectorError) {
    log.fail(pc.bold(err.message));
    if (err.detail) {
      say();
      for (const line of wrap(err.detail, 76)) say(`  ${line}`);
    }
    if (err instanceof ApiError && err.requestId) {
      say();
      say(pc.dim(`  request id  ${err.requestId}`));
    }
    say();
    say(`  ${pc.dim("try")}  ${pc.cyan(err.remedy)}`);
    say();
    return err.exitCode;
  }
  const message = err instanceof Error ? err.message : String(err);
  log.fail(pc.bold("unexpected error"));
  say();
  for (const line of wrap(message, 76)) say(`  ${line}`);
  say();
  say(
    `  ${pc.dim("this is a bug — please report it at")}  ` +
      // ⛔ The PUBLIC repo. This line is printed to every user on a crash, so it named
      // the private monorepo to everyone who ever hit a bug — the same defect as the
      // `bugs` field, in the one place a metadata check cannot see (W39-AB, D19106).
      pc.cyan("https://github.com/Zinn-Digital/zinnector/issues"),
  );
  if (process.env["ZINNECTOR_DEBUG"] && err instanceof Error && err.stack) {
    say();
    say(pc.dim(err.stack));
  } else {
    say(pc.dim("  re-run with ZINNECTOR_DEBUG=1 for a stack trace"));
  }
  say();
  return 70;
}

export { pc };
