import type { Command } from "commander";
import { ZinnApi, sleep } from "../lib/api.js";
import { ApiError, ZinnectorError } from "../lib/errors.js";
import { looksLikeId, resolveSite } from "../lib/resolve.js";
import { confirm, isInteractive, secret } from "../lib/prompt.js";
import { data, heading, log, orDash, pc, spinner, table } from "../lib/ui.js";
import { statusChip } from "./sites.js";
import { existsSync, statSync } from "node:fs";
import { basename, resolve as resolvePath } from "node:path";
import { LINK, packSummary, readLink, uploadAndBuild, writeLink } from "../lib/upload.js";
import { newerLines, sinceWindow } from "../lib/logfollow.js";

/**
 * Zinn Deploy — container apps (`/v1/containers`).
 *
 * The CLI once had no way to reach an app at all. 0.1.8 predates the
 * container API, so even `zinnector api call listContainers` answered "no API operation". It is
 * `zinnector apps …` rather than `zinnector deploy`, so the
 * WordPress `deploy` keeps its meaning.
 *
 * ⛔ Which organisation. `GET /v1/containers` answers `[]` when the credential reaches several
 * organisations (an org plus its client sub-accounts) and none is named.
 * The Raycast and VS Code clients hit exactly that. So a list or a create always NAMES the org: `--org`, else the key's own org from
 * `/v1/api-keys/current`, else the person's single membership. Reads by app id need no org.
 */

export interface ContainerApp {
  id: string;
  org_id?: string;
  name: string;
  slug?: string;
  status: string;
  status_detail?: string;
  plan: string;
  host?: string;
  port?: number;
  health_path?: string;
  /** The app stores files: `/data` stays after a deploy. */
  volume?: boolean;
  /** Whether a disk can be added to this app now; false while that is not open to everybody. */
  disk_open?: boolean;
  auto_deploy?: boolean;
  /** A pull request gets its own preview app (paid plans). */
  pr_previews?: boolean;
  /** Set on a PREVIEW app only: the app it previews and its pull request. */
  preview?: { of: string; pr?: number | null; repo?: string; sha?: string } | null;
  current_release?: number | null;
  custom_domains?: string[];
  https_domains?: string[];
  domain_target?: string;
  env?: Record<string, string>;
  secret_names?: string[];
  sleep?: { sleeps_when_idle?: boolean; asleep?: boolean; stopped_after_failure?: boolean };
  /** Set while the customer has stopped the app by hand; null = not stopped by hand. */
  stopped_at?: string | null;
  created_at?: string;
}

/** The live preview apps of ``app``, newest pull request first. */
export function previewsOf(app: ContainerApp, rows: ContainerApp[]): ContainerApp[] {
  return rows
    .filter((r) => r.preview?.of === app.id && r.status !== "deleting" && r.status !== "deleted")
    .sort((a, b) => (b.preview?.pr ?? 0) - (a.preview?.pr ?? 0));
}

/** Where a managed database is bought (the dashboard's Databases page). */
export const DATABASES_URL = "https://app.zinndigital.com/databases";

export interface ManagedDb {
  id: string;
  label: string;
  engine: string;
  engine_label?: string;
  status: string;
  host?: string;
  port?: number;
}

export async function listDatabases(api: ZinnApi): Promise<ManagedDb[]> {
  const res = await api.get<{ databases?: ManagedDb[] }>("/v1/databases");
  return (res.databases ?? []).filter((d) => d.status !== "deleted" && d.status !== "deleting");
}

/** The database ``ref`` names (id or name), or the account's only PostgreSQL one. */
export function pickDatabase(
  rows: ManagedDb[],
  ref: string | undefined,
  appName: string,
  retry: { buy: string; choose: string } = {
    buy: `zinnector apps db add ${appName}`,
    choose: `zinnector apps db add ${appName}`,
  },
): ManagedDb {
  if (ref) {
    const want = ref.toLowerCase();
    const hit = rows.find((d) => d.id === ref || d.label.toLowerCase() === want);
    if (hit) return hit;
    throw new ZinnectorError({
      message: `no managed database called ${ref}`,
      remedy: rows.length
        ? `one of: ${rows.map((d) => d.label).join(", ")}`
        : `buy one at ${DATABASES_URL}, then: ${retry.buy}`,
    });
  }
  const pg = rows.filter((d) => d.engine === "postgres");
  if (pg.length === 1) return pg[0]!;
  if (pg.length === 0) {
    throw new ZinnectorError({
      message: "this account has no managed PostgreSQL database yet",
      remedy: `buy one at ${DATABASES_URL}, then: ${retry.buy}`,
    });
  }
  throw new ZinnectorError({
    message: "this account has more than one PostgreSQL database: say which",
    remedy: `${retry.choose} <${pg.map((d) => d.label).join("|")}>`,
  });
}

interface ContainerList {
  results?: ContainerApp[];
  plans?: {
    code: string;
    memory_mb?: number;
    price_minor?: number;
    currency?: string;
    available?: number;
  }[];
  needs_plan?: boolean;
  open?: boolean;
  builds_open?: boolean;
  locations?: Location[];
}

export interface Location {
  code: string;
  city: string;
  country: string;
}

/** `GET /v1/containers/{appId}/move`. */
export interface MoveState {
  location: string;
  secrets_needed: string[];
  next_allowed_at: string | null;
  places: { location: string; refusal: { message: string } | null }[];
  move: { id: string; to_location: string; status: string } | null;
}

interface Release {
  number: number;
  image: string;
  status: string;
  detail?: string;
  rollback_of?: number | null;
  created_at?: string;
}

export interface Build {
  id: string;
  number?: number;
  status: string;
  git_url?: string;
  git_ref?: string;
  detail?: string;
  release?: number | null;
  log_tail?: string;
  failure_code?: string;
  failure_file?: string;
  created_at?: string;
  finished_at?: string | null;
}

interface Logs {
  filter?: { searched_lines: number; matched_lines: number } | null;
  pods?: { pod: string; ready?: boolean; restarts?: number; text?: string }[];
  cause?: { cause?: string; name?: string };
}

export interface LiveOptions {
  on?: boolean;
  off?: boolean;
  newKey?: boolean;
  send?: string;
  org?: string;
}

/** What `apps live` changes, or null when it only shows or sends. One thing at a time. */
export function liveChange(opts: LiveOptions): { enabled?: boolean; new_key?: boolean } | null {
  if ([opts.on, opts.off, opts.newKey, opts.send].filter(Boolean).length > 1) {
    throw new ZinnectorError({
      message: "use one of --on, --off, --new-key and --send at a time",
      remedy: "zinnector apps live <app> --on",
    });
  }
  if (opts.on || opts.off) return { enabled: Boolean(opts.on) };
  return opts.newKey ? { new_key: true } : null;
}

/** The live address of an app: its first custom domain with HTTPS working, else its own host. */
export function liveUrl(app: Pick<ContainerApp, "host" | "https_domains">): string {
  const host = app.https_domains?.[0] ?? app.host;
  return host ? `https://${host}` : "";
}

/** `KEY=value` pairs from the command line. A value may itself contain `=`. */
export function parsePairs(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const at = p.indexOf("=");
    if (at <= 0) {
      throw new ZinnectorError({
        message: `“${p}” is not KEY=value`,
        remedy: "zinnector apps env set my-app PORT=8080 NODE_ENV=production",
      });
    }
    out[p.slice(0, at)] = p.slice(at + 1);
  }
  return out;
}

/** Match an app by id, name, slug or host — case-insensitive, `https://` and paths ignored. */
export function pickApp(apps: ContainerApp[], ref: string): ContainerApp {
  const needle = ref
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  const hit = apps.find(
    (a) =>
      a.id === ref ||
      a.name.toLowerCase() === needle ||
      a.slug?.toLowerCase() === needle ||
      a.host?.toLowerCase() === needle ||
      (a.custom_domains ?? []).some((d) => d.toLowerCase() === needle),
  );
  if (hit) return hit;
  throw new ZinnectorError({
    message: `no app matching “${ref}”`,
    detail:
      apps.length === 0
        ? "This organisation has no apps yet."
        : `Apps here: ${apps.map((a) => a.name).join(", ")}.`,
    remedy: "zinnector apps",
  });
}

/** A build is finished when it has succeeded or failed; anything else is still moving. */
export function buildDone(status: string): boolean {
  return status === "succeeded" || status === "failed";
}

async function orgFor(api: ZinnApi, explicit?: string): Promise<string> {
  if (explicit) return explicit;
  if (!api.isPerson) {
    const me = await api.get<{ org_id?: string }>("/v1/api-keys/current");
    if (me.org_id) return me.org_id;
  } else {
    const me = await api.get<{ memberships?: { org_id: string }[] }>("/v1/me");
    const orgs = [...new Set((me.memberships ?? []).map((m) => m.org_id))];
    if (orgs.length === 1 && orgs[0]) return orgs[0];
    if (orgs.length > 1) {
      throw new ZinnectorError({
        message: "you belong to more than one organisation — say which",
        detail: `Organisations: ${orgs.join(", ")}.`,
        remedy: "zinnector apps --org <organisation id>",
      });
    }
  }
  throw new ZinnectorError({
    message: "could not tell which organisation to use",
    remedy: "zinnector apps --org <organisation id>",
  });
}

async function listApps(api: ZinnApi, org?: string): Promise<ContainerList> {
  return api.get<ContainerList>("/v1/containers", { org_id: await orgFor(api, org) });
}

async function resolveApp(api: ZinnApi, ref: string, org?: string): Promise<ContainerApp> {
  if (looksLikeId(ref)) return api.get<ContainerApp>(`/v1/containers/${ref}`);
  return pickApp((await listApps(api, org)).results ?? [], ref);
}

/** The full app row (the list row lacks nothing today, but env and secrets are read fresh). */
async function fetchApp(api: ZinnApi, ref: string, org?: string): Promise<ContainerApp> {
  const { id } = await resolveApp(api, ref, org);
  return api.get<ContainerApp>(`/v1/containers/${id}`);
}

function patch<T>(api: ZinnApi, path: string, body: unknown): Promise<T> {
  return api.request<T>(path, { method: "PATCH", body });
}

async function waitForBuild(
  api: ZinnApi,
  appId: string,
  build: Build,
  timeoutMin: number,
): Promise<Build> {
  const sp = spinner(`build #${build.number ?? ""} ${build.status}`);
  const until = Date.now() + timeoutMin * 60_000;
  let b = build;
  while (!buildDone(b.status) && Date.now() < until) {
    await sleep(5000);
    b = await api.get<Build>(`/v1/containers/${appId}/builds/${b.id}`);
    sp.update(`build #${b.number ?? ""} ${b.status}`);
  }
  if (b.status === "succeeded") sp.succeed(`build #${b.number ?? ""} succeeded`);
  else if (b.status === "failed") sp.fail(`build #${b.number ?? ""} failed`);
  else sp.stop(`build #${b.number ?? ""} still ${b.status} after ${timeoutMin} min`);
  return b;
}

/**
 * Wait for the rollout. `before` is the release that was live BEFORE this change: a deploy or a
 * rollback is a NEW release, so an app still `running` on the old number has not rolled out yet
 * (the first poll can land before the engine flips the status to `deploying`).
 */
export function stillRolling(app: ContainerApp, before?: number | null): boolean {
  if (app.status === "deploying") return true;
  if (app.status === "failed" || before === undefined || before === null) return false;
  return (app.current_release ?? 0) <= before;
}

async function listReleases(api: ZinnApi, appId: string): Promise<Release[]> {
  const res = await api.get<{ results?: Release[] } | Release[]>(
    `/v1/containers/${appId}/releases`,
  );
  return Array.isArray(res) ? res : (res.results ?? []);
}

const newestNumber = (rows: Release[]): number => Math.max(0, ...rows.map((r) => r.number));

/**
 * The newest release made after `seen` when it did not start. The engine then keeps the older
 * release serving and the app reads `running`, so the app row alone never says this deploy failed.
 */
export function failedSince(rows: Release[], seen: number): Release | undefined {
  const newest = rows.find((r) => r.number === newestNumber(rows));
  return newest && newest.number > seen && newest.status === "failed" ? newest : undefined;
}

/** The release a plain `rollback` goes back to: the newest older one that really ran. */
export function previousRelease(rows: Release[], current?: number | null): Release | undefined {
  return rows
    .filter(
      (r) =>
        r.number < (current ?? Infinity) &&
        (r.status === "live" || r.status === "superseded") &&
        r.detail !== "superseded before it ran",
    )
    .sort((a, b) => b.number - a.number)[0];
}

/** How one release ended, or how far it is (`GET /v1/containers/{id}/releases/{number}`). */
export interface ReleaseOutcome {
  release: number;
  outcome: "started" | "starting" | "died" | "replaced" | "unknown";
  final: boolean;
  crash?: { reason?: string } | null;
  fix?: { do: string; how: string }[];
  pods?: { ready: boolean; text: string }[];
}

const OUTCOME_EVERY_MS = 10_000;
/** The engine tries a dead app again; one that is still dead after this long is not coming up. */
const DEAD_FOR_MS = 30_000;

/** What `store-files` says before it does anything (the same facts as the dashboard's question). */
const STORE_FILES_FACTS = [
  "Visitors see a maintenance page for some minutes while the files in /data are copied and checked. Then the app restarts with the disk.",
  "Not kept: what the app itself writes in the last seconds before the restart, and files outside /data.",
  "You cannot remove the disk later.",
] as const;

/** Wait for the copy behind `store-files`: its state is the newest `before_disk` backup. */
async function waitForDisk(api: ZinnApi, appId: string, minutes: number): Promise<ContainerApp> {
  const sp = spinner("copying the files in /data to the disk");
  const until = Date.now() + minutes * 60_000;
  for (;;) {
    const app = await api.get<ContainerApp>(`/v1/containers/${appId}`);
    if (app.volume) {
      sp.succeed("the disk is there");
      return app;
    }
    const list = await api.get<{ results?: { kind: string; status: string; error?: string }[] }>(
      `/v1/containers/${appId}/backups`,
    );
    const row = (list.results ?? []).find((b) => b.kind === "before_disk");
    if (row?.status === "failed") {
      sp.fail("the disk was not added");
      throw new ZinnectorError({
        message: "the disk was not added; the app runs on without it",
        detail: row.error || "The copy did not finish.",
        remedy: `zinnector apps store-files ${app.name}`,
      });
    }
    if (Date.now() >= until) {
      sp.fail("still copying");
      throw new ZinnectorError({
        message: `the files are still being copied after ${minutes} minutes`,
        detail: "The copy goes on without this command.",
        remedy: `zinnector apps status ${app.name}`,
      });
    }
    await sleep(3000);
  }
}

/** A location by its code or its city, in any case: `sin` and `Singapore` are the same place. */
export function pickLocation(places: Location[], wanted: string): string {
  const w = wanted.trim().toLowerCase();
  const hit = places.find((p) => p.code.toLowerCase() === w || p.city.toLowerCase() === w);
  if (hit) return hit.code;
  throw new ZinnectorError({
    message: `there is no location called ${wanted}`,
    detail: `Locations: ${places.map((p) => `${p.code} (${p.city}, ${p.country})`).join(", ")}.`,
    remedy: "use one of these codes or cities",
  });
}

/**
 * The values a move needs. A secret is never read back from us and never taken from the command
 * line: typed without an echo, or read from an environment variable of the same name.
 */
async function moveSecrets(names: string[], fromEnv: boolean): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = fromEnv ? process.env[name] : isInteractive() ? await secret(name) : undefined;
    if (!value) {
      throw new ZinnectorError({
        message: `the move needs the value of ${name} again`,
        detail: `Secrets of this app: ${names.join(", ")}. Their values can never be read back from us.`,
        remedy: "set environment variables of the same names and add --secrets-from-env",
      });
    }
    out[name] = value;
  }
  return out;
}

async function waitForMove(
  api: ZinnApi,
  app: ContainerApp,
  city: (code: string) => string,
  minutes: number,
): Promise<MoveState> {
  const sp = spinner(`moving ${app.name}`);
  const until = Date.now() + minutes * 60_000;
  for (;;) {
    const now = await api.get<MoveState>(`/v1/containers/${app.id}/move`);
    // `draining`: visitors already get the new place; the old one serves on for 11 more minutes.
    if (now.move?.status === "done" || now.move?.status === "draining") {
      sp.succeed(`${app.name} runs in ${city(now.location)}`);
      return now;
    }
    if (now.move?.status === "failed") {
      sp.fail("the app did not move");
      throw new ZinnectorError({
        message: `${app.name} did not move; it runs on in ${city(now.location)}, unchanged`,
        detail: "It did not start in the new location in time.",
        remedy: `zinnector apps logs ${app.name}`,
      });
    }
    if (Date.now() >= until) {
      sp.fail("still moving");
      throw new ZinnectorError({
        message: `the move is not finished after ${minutes} minutes`,
        detail: "It goes on without this command.",
        remedy: `zinnector apps move ${app.name}`,
      });
    }
    await sleep(3000);
  }
}

/** The outcome of the newest release after `seen`; an unreadable answer is never an error here. */
async function newestOutcome(
  api: ZinnApi,
  appId: string,
  seen: number,
): Promise<ReleaseOutcome | undefined> {
  try {
    const number = newestNumber(await listReleases(api, appId));
    if (number <= seen) return undefined;
    return await api.get<ReleaseOutcome>(`/v1/containers/${appId}/releases/${number}`);
  } catch {
    return undefined; // an engine without this call, or one failed read: the wait goes on
  }
}

/** Why a release died: the reason, the first repair step and the last lines it printed. */
function printDeath(o: ReleaseOutcome): void {
  if (o.crash?.reason) log.plain(`  ${o.crash.reason}`);
  const first = o.fix?.[0];
  if (first) log.step(`${first.do}: ${first.how}`);
  const text = (o.pods ?? []).find((p) => p.text.trim())?.text.trimEnd();
  if (text) log.dim(text.split("\n").slice(-25).join("\n"));
}

/**
 * Wait until the new release serves. `seen` is the newest release number BEFORE this change.
 * A release that failed or never came live in time ends the command with exit code 1, and so
 * does one whose app keeps dying: its last lines are printed after about half a minute.
 */
export async function waitForRunning(
  api: ZinnApi,
  appId: string,
  timeoutMin: number,
  before: number | null | undefined,
  seen: number,
): Promise<ContainerApp> {
  const sp = spinner("rolling out");
  const until = Date.now() + timeoutMin * 60_000;
  let app = await api.get<ContainerApp>(`/v1/containers/${appId}`);
  let failed: Release | undefined;
  let died: ReleaseOutcome | undefined;
  let diedSince = 0;
  let nextOutcome = Date.now() + OUTCOME_EVERY_MS;
  while (stillRolling(app, before) && Date.now() < until) {
    if (Date.now() >= nextOutcome) {
      const now = await newestOutcome(api, appId, seen);
      nextOutcome = Date.now() + OUTCOME_EVERY_MS;
      if (now?.outcome === "died") {
        if (died?.release !== now.release) diedSince = Date.now();
        died = now;
        if (now.final || Date.now() - diedSince >= DEAD_FOR_MS) break;
      } else if (now && now.outcome !== "unknown") died = undefined;
    }
    if (app.status !== "deploying") {
      failed = failedSince(await listReleases(api, appId), seen);
      if (failed) break;
    }
    await sleep(3000);
    app = await api.get<ContainerApp>(`/v1/containers/${appId}`);
  }
  const up = app.status === "running" || app.status === "sleeping";
  if (up && !failed && !stillRolling(app, before)) {
    sp.succeed(`${app.status} · ${liveUrl(app)}`);
    return app;
  }
  process.exitCode = 1;
  if (!died) {
    const last = await newestOutcome(api, appId, seen);
    if (last?.outcome === "died") died = last;
  }
  if (failed || died) {
    // Read again: the app row may be older than the release list that told us.
    app = await api.get<ContainerApp>(`/v1/containers/${appId}`);
    const number = failed?.number ?? died?.release ?? 0;
    const why = failed?.detail ? `: ${failed.detail}` : "";
    sp.fail(`release r${number} did not start${why}`);
    if (died?.release === number) printDeath(died);
    if (app.current_release && app.current_release < number)
      log.step(`r${app.current_release} still serves your visitors · ${liveUrl(app)}`);
    log.step(`why and how to fix it: zinnector apps diagnose ${app.name}`);
  } else if (up || app.status === "deploying") {
    sp.fail(`the new release is not live after ${timeoutMin} min`);
    log.step(`see where it is: zinnector apps status ${app.name}`);
  } else sp.fail(`${app.status}${app.status_detail ? ` — ${app.status_detail}` : ""}`);
  return app;
}

interface FollowOpts {
  wait: boolean;
  json?: boolean;
  minutes: number;
}

/** After a build is queued: wait for it, show why it failed, then wait for the rollout. */
async function followBuild(
  api: ZinnApi,
  app: ContainerApp,
  queued: Build,
  opts: FollowOpts,
): Promise<void> {
  if (!opts.wait) {
    if (opts.json) return data(JSON.stringify(queued, null, 2));
    log.ok(`build #${queued.number ?? ""} queued for ${pc.bold(app.name)}`);
    log.step(`watch it: zinnector apps builds ${app.name}`);
    return;
  }
  const seen = newestNumber(await listReleases(api, app.id));
  const build = await waitForBuild(api, app.id, queued, opts.minutes);
  if (build.status !== "succeeded") {
    if (opts.json) return data(JSON.stringify(build, null, 2));
    process.exitCode = 1;
    if (build.status === "failed") {
      const full = await api.get<Build>(`/v1/containers/${app.id}/builds/${build.id}`);
      if (full.detail) log.plain(`  ${full.detail}`);
      if (full.log_tail) log.dim(full.log_tail.split("\n").slice(-25).join("\n"));
      log.step(`why and how to fix it: zinnector apps diagnose ${app.name}`);
    }
    return;
  }
  const after = await waitForRunning(api, app.id, opts.minutes, app.current_release, seen);
  if (opts.json) data(JSON.stringify(after, null, 2));
}

/** Which app a folder deploys to: --app, else its `.zinn/app.json` link, else the folder's name. */
async function appForFolder(
  api: ZinnApi,
  dir: string,
  opts: { app?: string; org?: string; json?: boolean },
): Promise<ContainerApp> {
  if (opts.app) return resolveApp(api, opts.app, opts.org);
  const link = await readLink(dir);
  if (link?.app_id) return api.get<ContainerApp>(`/v1/containers/${link.app_id}`);
  const name = basename(dir);
  const list = (await listApps(api, opts.org)).results ?? [];
  const found = list.find((a) => a.name === name || a.slug === name);
  if (found) return found;
  // One command for a first deploy: create the app on the free plan (a $0 order).
  const org = await orgFor(api, opts.org);
  const app = await api
    .request<ContainerApp>("/v1/containers", {
      method: "POST",
      body: { name, plan: "ctr_free" },
      query: { org_id: org },
      idempotent: true,
    })
    .catch((e: unknown) => {
      if (e instanceof ApiError && (e.status === 402 || e.status === 400 || e.status === 409)) {
        throw new ZinnectorError({
          message: `no app called ${name}, and one could not be created on the free plan`,
          detail: e.detail ?? e.message,
          remedy: `zinnector apps deploy . --app <your app>   (see zinnector apps list)`,
        });
      }
      throw e;
    });
  if (!opts.json) log.ok(`created ${pc.bold(app.name)} (free plan) · ${app.id}`);
  return app;
}

/** `apps logs --follow`: the tail once, then every new line until Ctrl-C (owner idea 2). */
export async function followLogs(
  api: ZinnApi,
  app: Pick<ContainerApp, "id" | "name">,
  lines: number,
  json: boolean,
  opts: { intervalMs?: number; stop?: () => boolean; q?: string; errors?: boolean } = {},
): Promise<void> {
  const interval = opts.intervalMs ?? 2000;
  let stopped = false;
  const onInt = (): void => {
    stopped = true;
  };
  process.once("SIGINT", onInt);
  const last = new Map<string, string>();
  let polledAt = 0;
  try {
    for (;;) {
      const since = polledAt ? sinceWindow(Date.now() - polledAt) : undefined;
      polledAt = Date.now();
      const res = await api.get<Logs>(`/v1/containers/${app.id}/logs`, {
        lines: since ? 1000 : lines,
        since_seconds: since,
        q: opts.q,
        errors: opts.errors ? true : undefined,
      });
      const pods = res.pods ?? [];
      const many = pods.length > 1;
      for (const p of pods) {
        const step = newerLines(p.text ?? "", last.get(p.pod) ?? "");
        last.set(p.pod, step.last);
        for (const line of step.lines) {
          if (json) data(JSON.stringify({ pod: p.pod, line }));
          else data(many ? `${pc.dim(p.pod)} ${line}` : line);
        }
      }
      if (!since && !json) log.dim(`following ${app.name}; Ctrl-C to stop`);
      if (stopped || opts.stop?.()) return;
      await sleep(interval);
      if (stopped || opts.stop?.()) return;
    }
  } finally {
    process.removeListener("SIGINT", onInt);
  }
}

async function deployFolder(
  api: ZinnApi,
  dir: string,
  opts: {
    app?: string;
    org?: string;
    json?: boolean;
    wait: boolean;
    dockerfile: string;
    minutes: number;
  },
): Promise<void> {
  const app = await appForFolder(api, dir, opts);
  const { build, plan, bytes } = await uploadAndBuild<Build>(api, app.id, dir, opts.dockerfile);
  if (!opts.json) for (const line of packSummary(plan, bytes)) log.step(line);
  const link = await readLink(dir);
  if (link?.app_id !== app.id) {
    await writeLink(dir, { app_id: app.id, name: app.name, host: app.host ?? "" });
    if (!opts.json) log.dim(`  linked this folder to ${app.name} (${LINK})`);
  }
  await followBuild(api, app, build, opts);
}

/** `GET /v1/sites/{siteId}/zinn-deploy`: what it takes to put a site on Zinn® Deploy. */
interface SiteOnDeploy {
  open: boolean;
  suits: boolean;
  reason: string | null;
  apps: { id: string; name: string; host: string; in_use: boolean }[];
}

const NOT_SUITED: Record<string, string> = {
  site_not_active: "The site is not active at the moment.",
  needs_own_server: "Zinn® Deploy takes static and Node.js sites; this one stays on its server.",
  git_server: "Its repository is not on github.com or gitlab.com.",
  needs_git: "A Node.js site is built from its source code: connect its Git repository first.",
  files_not_known: "Its files were uploaded by hand, so there is no source to build from.",
};

interface FromSiteOptions {
  app?: string;
  plan: string;
  name?: string;
  copyEnv?: boolean;
  yes?: boolean;
  wait: boolean;
  timeout: string;
  json?: boolean;
}

/** The site itself never changes: a copy goes to a new app, or to the one named with --app. */
async function siteToApp(
  api: ZinnApi,
  ref: string | undefined,
  opts: FromSiteOptions,
): Promise<void> {
  const site = await resolveSite(api, ref);
  const label = site.primary_domain || site.name;
  const page = `https://app.zinndigital.com/sites/${site.id}/deploy`;
  const state = await api.get<SiteOnDeploy>(`/v1/sites/${site.id}/zinn-deploy`);
  if (!state.open || !state.suits) {
    throw new ZinnectorError({
      message: `${label} cannot go to Zinn® Deploy as it is`,
      detail: NOT_SUITED[state.reason ?? ""] ?? "Zinn® Deploy is not open for this account now.",
      remedy: `${page}  (the page says what to do)`,
    });
  }
  const body: Record<string, unknown> = { copy_env: Boolean(opts.copyEnv) };
  if (opts.app) {
    const wanted = opts.app.toLowerCase();
    const app = state.apps.find((a) => [a.id, a.name.toLowerCase(), a.host].includes(wanted));
    if (!app) {
      throw new ZinnectorError({
        message: `no app called ${opts.app} in the account of ${label}`,
        remedy: "zinnector apps list",
      });
    }
    if (app.in_use) {
      const sure =
        opts.yes ||
        (await confirm(`${app.name} shows something else now. Replace it with ${label}?`, false));
      if (!sure) {
        throw new ZinnectorError({
          message: `${app.name} shows something else now, so nothing was started`,
          remedy: "add --yes to replace it, or leave out --app to make a new app",
        });
      }
      body["confirm_replace"] = true;
    }
    body["app_id"] = app.id;
  } else {
    body["plan"] = opts.plan;
    if (opts.name) body["name"] = opts.name;
  }
  const out = await api
    .request<{ app: ContainerApp; build: Build; env_skipped: string[] }>(
      `/v1/sites/${site.id}/zinn-deploy`,
      { method: "POST", body, idempotent: true },
    )
    .catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 402) {
        throw new ZinnectorError({
          message: `no ${opts.plan} plan is free to put this site on`,
          detail: e.detail ?? "Each plan runs one app; the free plan is a $0 order.",
          remedy: `${page}  (one press there makes the free plan and starts)`,
        });
      }
      // `free_one`, `free_person`, ...: the account's free app is used; the page cannot help here.
      if (e instanceof ApiError && e.status === 409 && e.code?.toLowerCase().startsWith("free_")) {
        throw new ZinnectorError({
          message: `${label} cannot have a new app on the free plan`,
          detail: e.detail ?? e.message,
          remedy: "add --plan <code> for a paid plan you have, or --app <app> for an app you have",
        });
      }
      throw e;
    });
  if (!opts.json) {
    log.ok(`${label} goes to ${pc.bold(out.app.name)} · ${liveUrl(out.app)}`);
    log.dim("  The site you have now does not change.");
    if (out.env_skipped.length) log.warn(`variables not copied: ${out.env_skipped.join(", ")}`);
  }
  await followBuild(api, out.app, out.build, {
    wait: opts.wait,
    json: opts.json,
    minutes: Number(opts.timeout) || 20,
  });
}

export function registerApps(program: Command): void {
  const apps = program
    .command("apps")
    .description(
      "Zinn® Deploy container apps: create, deploy from git or an image, logs, env, domains, rollback",
    );
  const prof = () => ZinnApi.fromEnv(program.opts()["profile"]);

  apps
    .command("list", { isDefault: true })
    .description("list the organisation's apps, their status and live address")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (opts: { org?: string; json?: boolean }) => {
      const res = await listApps(prof(), opts.org);
      const rows = res.results ?? [];
      if (opts.json) return data(JSON.stringify(rows, null, 2));
      heading("Apps", `${rows.length}`);
      if (rows.length === 0) {
        log.plain("");
        log.info("no apps yet");
        log.dim(
          "  zinnector apps create my-app   then   zinnector apps deploy my-app --git <repo url>",
        );
        log.plain("");
        return;
      }
      table(
        rows.map((a) => [
          pc.bold(a.name),
          statusChip(a.status),
          a.plan,
          a.current_release ? `r${a.current_release}` : pc.dim("—"),
          liveUrl(a),
        ]),
        { head: ["app", "status", "plan", "release", "address"] },
      );
      log.plain("");
    });

  apps
    .command("create")
    .argument("<name>", "the app's name")
    .description("create an app (nothing runs until its first deploy)")
    .option("--plan <code>", "ctr_free, ctr_512m, ctr_1g, ctr_2g, ctr_4g or ctr_8g", "ctr_free")
    .option("--port <n>", "the port the app listens on")
    .option("--health <path>", "health-check path, e.g. /healthz")
    .option("--store-files", "the app stores files: what it saves in /data stays after a deploy")
    .option("--location <place>", "where it runs, by code or city (default: Nuremberg)")
    .option("--env <KEY=value...>", "plain environment variables")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(
      async (
        name: string,
        opts: {
          plan: string;
          port?: string;
          health?: string;
          storeFiles?: boolean;
          location?: string;
          env?: string[];
          org?: string;
          json?: boolean;
        },
      ) => {
        const api = prof();
        const org = await orgFor(api, opts.org);
        const body: Record<string, unknown> = { name, plan: opts.plan };
        if (opts.port) body["port"] = Number(opts.port);
        if (opts.health) body["health_path"] = opts.health;
        if (opts.storeFiles) body["volume"] = true;
        if (opts.location) {
          body["location"] = pickLocation(
            (await listApps(api, org)).locations ?? [],
            opts.location,
          );
        }
        if (opts.env?.length) body["env"] = parsePairs(opts.env);
        const app = await api
          .request<ContainerApp>("/v1/containers", {
            method: "POST",
            body,
            query: { org_id: org },
            idempotent: true,
          })
          .catch((e: unknown) => {
            // 402: every app runs on its own plan, bought first (the free one is a $0 order).
            // The generic 402 remedy pointed at the API health check, which says nothing here.
            if (e instanceof ApiError && e.status === 402) {
              throw new ZinnectorError({
                message: `no ${opts.plan} plan is free to put this app on`,
                detail: e.detail ?? "Each plan runs one app; the free plan is a $0 order.",
                remedy: "https://app.zinndigital.com/deploy  (pick a plan, then run this again)",
              });
            }
            throw e;
          });
        if (opts.json) return data(JSON.stringify(app, null, 2));
        log.ok(`created ${pc.bold(app.name)} (${app.plan}) · ${app.id}`);
        log.step(`next: zinnector apps deploy ${app.name} --git https://github.com/you/repo`);
      },
    );

  apps
    .command("from-site")
    .argument("[site]", "a site id, primary domain or name (default: the linked site)")
    .description("put a copy of a hosted site on Zinn® Deploy; the site itself does not change")
    .option("--app <app>", "an app you already have (default: a new app)")
    .option("--plan <code>", "the plan of the new app", "ctr_free")
    .option("--name <name>", "the name of the new app (default: the site's domain)")
    .option("--copy-env", "copy the site's build variables; the app keeps them as secrets")
    .option("--yes", "replace what the app named with --app shows now")
    .option("--no-wait", "return once the build is queued")
    .option("--timeout <minutes>", "how long to wait", "20")
    .option("--json", "machine-readable output")
    .action((ref: string | undefined, opts: FromSiteOptions) => siteToApp(prof(), ref, opts));

  apps
    .command("status")
    .argument("<app>", "the app, by name, host or id")
    .description("one app: status, release, address, plan, env names")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { org?: string; json?: boolean }) => {
      const api = prof();
      const app = await fetchApp(api, ref, opts.org);
      if (opts.json) return data(JSON.stringify(app, null, 2));
      heading(app.name, app.id);
      table(
        [
          [
            "status",
            statusChip(app.status) + (app.status_detail ? pc.dim(`  ${app.status_detail}`) : ""),
          ],
          ["address", liveUrl(app) || pc.dim("—")],
          ["plan", app.plan],
          ["release", app.current_release ? `r${app.current_release}` : pc.dim("none yet")],
          ["port", orDash(app.port)],
          ["health path", orDash(app.health_path)],
          ["stores files", app.volume ? "yes, in /data" : "no"],
          ["auto deploy", app.auto_deploy ? "on" : "off"],
          ["domains", (app.custom_domains ?? []).join(", ") || pc.dim("—")],
          ["env", Object.keys(app.env ?? {}).join(", ") || pc.dim("—")],
          ["secrets", (app.secret_names ?? []).join(", ") || pc.dim("—")],
        ].map(([k, v]) => [pc.dim(k ?? ""), v ?? ""]),
      );
      log.plain("");
    });

  apps
    .command("deploy")
    .argument("[target]", "a local folder to deploy (e.g. .), or the app with --git / --image")
    .description(
      "deploy a local folder (no git needed), build a public git repository, or deploy an image; every build starts clean",
    )
    .option(
      "--app <app>",
      "the app to deploy a folder to (default: .zinn/app.json, else the folder's name)",
    )
    .option("--git <url>", "a public git repository to build")
    .option("--ref <ref>", "branch, tag or commit to build")
    .option("--dockerfile <path>", "Dockerfile path, or zinn:auto to detect the stack", "zinn:auto")
    .option("--image <ref>", "deploy this image instead of building")
    .option("--no-wait", "return once the build is queued")
    .option("--timeout <minutes>", "how long to wait", "20")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(
      async (
        target: string | undefined,
        opts: {
          app?: string;
          git?: string;
          ref?: string;
          dockerfile: string;
          image?: string;
          wait: boolean;
          timeout: string;
          org?: string;
          json?: boolean;
        },
      ) => {
        const minutes = Number(opts.timeout) || 20;
        if (opts.git && opts.image) {
          throw new ZinnectorError({
            message: "say what to deploy: a folder, --git <repository url> or --image <image>",
            remedy:
              "zinnector apps deploy .   or   zinnector apps deploy my-app --git https://github.com/you/repo",
          });
        }
        if (!opts.git && !opts.image) {
          const dir = resolvePath(target ?? ".");
          if (!existsSync(dir) || !statSync(dir).isDirectory()) {
            throw new ZinnectorError({
              message: `${target ?? "."} is not a folder, and no --git or --image was given`,
              remedy:
                "zinnector apps deploy .   (this folder)   or   zinnector apps deploy my-app --git https://github.com/you/repo",
            });
          }
          return deployFolder(prof(), dir, { ...opts, minutes });
        }
        if (!target) {
          throw new ZinnectorError({
            message: "say which app to deploy to",
            remedy: "zinnector apps deploy my-app --git https://github.com/you/repo",
          });
        }
        const api = prof();
        const app = await resolveApp(api, target, opts.org);
        if (opts.image) {
          const seen = opts.wait ? newestNumber(await listReleases(api, app.id)) : 0;
          const out = await api.post<unknown>(`/v1/containers/${app.id}/deploy`, {
            image: opts.image,
          });
          if (opts.json && !opts.wait) return data(JSON.stringify(out, null, 2));
          log.ok(`deploying ${opts.image} to ${pc.bold(app.name)}`);
          if (!opts.wait) return;
          const after = await waitForRunning(api, app.id, minutes, app.current_release, seen);
          if (opts.json) data(JSON.stringify(after, null, 2));
          return;
        }
        const body: Record<string, unknown> = {
          git_url: opts.git,
          dockerfile: opts.dockerfile,
          deploy: true,
        };
        if (opts.ref) body["git_ref"] = opts.ref;
        const build = await api.post<Build>(`/v1/containers/${app.id}/builds`, body);
        await followBuild(api, app, build, { ...opts, minutes });
      },
    );

  apps
    .command("builds")
    .argument("<app>", "the app, by name, host or id")
    .description("an app's builds, newest first")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { org?: string; json?: boolean }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const res = await api.get<{ results?: Build[] } | Build[]>(`/v1/containers/${app.id}/builds`);
      const rows = Array.isArray(res) ? res : (res.results ?? []);
      if (opts.json) return data(JSON.stringify(rows, null, 2));
      heading(`Builds — ${app.name}`, `${rows.length}`);
      table(
        rows
          .slice(0, 20)
          .map((b) => [
            `#${b.number ?? ""}`,
            statusChip(b.status),
            `${(b.git_url ?? "").replace(/^https:\/\//, "")}${b.git_ref ? `@${b.git_ref}` : ""}`,
            b.release ? `r${b.release}` : "",
            orDash(b.created_at?.slice(0, 16).replace("T", " ")),
          ]),
        { head: ["build", "status", "source", "release", "started"] },
      );
      log.plain("");
    });

  apps
    .command("releases")
    .argument("<app>", "the app, by name, host or id")
    .description("every release of an app, newest first")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { org?: string; json?: boolean }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const res = await api.get<{ results?: Release[] } | Release[]>(
        `/v1/containers/${app.id}/releases`,
      );
      const rows = Array.isArray(res) ? res : (res.results ?? []);
      if (opts.json) return data(JSON.stringify(rows, null, 2));
      heading(`Releases — ${app.name}`, `${rows.length}`);
      table(
        rows.map((r) => [
          `r${r.number}`,
          statusChip(r.status),
          r.image.replace(/@sha256:(.{12}).*$/, "@$1"),
          r.rollback_of ? `rollback of r${r.rollback_of}` : "",
          orDash(r.created_at?.slice(0, 16).replace("T", " ")),
        ]),
        { head: ["release", "status", "image", "", "created"] },
      );
      log.plain("");
    });

  apps
    .command("rollback")
    .argument("<app>", "the app, by name, host or id")
    .description("go back to an earlier release (runs as a new release)")
    .option("--to <release>", "the release number (default: the one before the live one)")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("-y, --yes", "do not ask")
    .action(async (ref: string, opts: { to?: string; org?: string; yes?: boolean }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      let target = opts.to ? Number(opts.to) : NaN;
      const rows = await listReleases(api, app.id);
      if (Number.isNaN(target)) {
        const prev = previousRelease(rows, app.current_release);
        if (!prev) {
          throw new ZinnectorError({
            message: "there is no earlier release to go back to",
            remedy: `zinnector apps releases ${app.name}`,
          });
        }
        target = prev.number;
      }
      if (
        !opts.yes &&
        isInteractive() &&
        !(await confirm(`roll ${app.name} back to r${target}?`, false))
      )
        return;
      await api.post(`/v1/containers/${app.id}/rollback`, { release: target });
      log.ok(`rolling ${pc.bold(app.name)} back to r${target}`);
      await waitForRunning(api, app.id, 10, app.current_release, newestNumber(rows));
    });

  apps
    .command("restart")
    .argument("<app>", "the app, by name, host or id")
    .description("restart the running release")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, opts: { org?: string }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      await api.post(`/v1/containers/${app.id}/heal`, { action: "restart" });
      log.ok(`restarting ${pc.bold(app.name)}`);
    });

  apps
    .command("store-files")
    .argument("<app>", "the app, by name, host or id")
    .description(
      "Not open yet. Give an app you already have a storage disk: what it saves in /data stays",
    )
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("-y, --yes", "do not ask")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { org?: string; yes?: boolean; json?: boolean }) => {
      const api = prof();
      let app = await fetchApp(api, ref, opts.org);
      if (!app.volume) {
        // Said before the facts and the question: a yes here could only be refused.
        if (app.disk_open === false) {
          throw new ZinnectorError({
            message: "adding a storage disk to an app you already have is not open yet",
            detail: "Nothing was changed. A new app can have one from the start.",
            remedy: "zinnector apps create <name> --store-files",
          });
        }
        if (!opts.yes) {
          if (!isInteractive()) {
            throw new ZinnectorError({
              message: "adding a storage disk needs --yes when nobody is there to confirm",
              detail: STORE_FILES_FACTS.join(" "),
              remedy: `zinnector apps store-files ${app.name} --yes`,
            });
          }
          for (const fact of STORE_FILES_FACTS) log.plain(fact);
          if (!(await confirm(`add a storage disk to ${app.name}?`, false))) return;
        }
        await patch<ContainerApp>(api, `/v1/containers/${app.id}`, { volume: true });
        app = await waitForDisk(api, app.id, 30);
      }
      if (opts.json) return data(JSON.stringify(app, null, 2));
      log.ok(`${pc.bold(app.name)} has a storage disk: files in /data stay after every deploy`);
    });

  apps
    .command("stop")
    .argument("<app>", "the app, by name, host or id")
    .description("stop an app until you start it again; its plan and price stay the same")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("-y, --yes", "do not ask")
    .action(async (ref: string, opts: { org?: string; yes?: boolean }) => {
      const api = prof();
      const app = await fetchApp(api, ref, opts.org);
      if (app.stopped_at) {
        log.ok(`${pc.bold(app.name)} is stopped already`);
        return;
      }
      if (!opts.yes) {
        if (!isInteractive()) {
          throw new ZinnectorError({
            message: "stopping an app needs --yes when nobody is there to confirm",
            remedy: `zinnector apps stop ${app.name} --yes`,
          });
        }
        if (!(await confirm(`stop ${app.name}? visitors see a "paused" page`, false))) return;
      }
      await api.post(`/v1/containers/${app.id}/stop`);
      log.ok(`stopping ${pc.bold(app.name)}`);
      log.dim(`  nothing is deleted; run it again with: zinnector apps start ${app.name}`);
    });

  apps
    .command("start")
    .argument("<app>", "the app, by name, host or id")
    .description("start a stopped app: its newest release runs again")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, opts: { org?: string }) => {
      const api = prof();
      const app = await fetchApp(api, ref, opts.org);
      const stopped = Boolean(app.stopped_at) || app.sleep?.stopped_after_failure === true;
      // Asked even when it is not stopped: the engine says why it holds an app (unpaid, limit).
      await api.post(`/v1/containers/${app.id}/start`);
      if (!stopped) {
        log.ok(`${pc.bold(app.name)} was not stopped; nothing changed`);
        return;
      }
      log.ok(`starting ${pc.bold(app.name)}`);
      log.dim(`  see when it is running: zinnector apps status ${app.name}`);
    });

  apps
    .command("move")
    .argument("<app>", "the app, by name, host or id")
    .argument("[location]", "the new location, by code or city (default: show where it can go)")
    .description("move an app to another location; an app can move once every 30 days")
    .option(
      "--secrets-from-env",
      "take the app's secrets from environment variables of the same names",
    )
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("-y, --yes", "do not ask")
    .option("--json", "machine-readable output")
    .action(
      async (
        ref: string,
        wanted: string | undefined,
        opts: { secretsFromEnv?: boolean; org?: string; yes?: boolean; json?: boolean },
      ) => {
        const api = prof();
        const app = await fetchApp(api, ref, opts.org);
        const path = `/v1/containers/${app.id}/move`;
        const now = await api.get<MoveState>(path);
        const places = (await listApps(api, app.org_id ?? opts.org)).locations ?? [];
        const city = (code: string) => places.find((p) => p.code === code)?.city ?? code;
        if (!wanted) {
          if (opts.json) return data(JSON.stringify(now, null, 2));
          heading(`${app.name} runs in ${city(now.location)}`, "");
          table(
            now.places.map((p) => [
              p.location,
              city(p.location),
              p.refusal ? p.refusal.message : "can move there now",
            ]),
            { head: ["code", "city", ""] },
          );
          log.plain("");
          return;
        }
        const to = pickLocation(places, wanted);
        const no = now.places.find((p) => p.location === to)?.refusal;
        if (no) {
          throw new ZinnectorError({
            message: no.message,
            remedy: `zinnector apps move ${app.name}`,
          });
        }
        if (to === now.location) {
          throw new ZinnectorError({
            message: `${app.name} runs in ${city(to)} already`,
            remedy: `zinnector apps move ${app.name}`,
          });
        }
        if (!opts.yes) {
          const facts = [
            "The old location answers until the app runs in the new one.",
            "Workers and scheduled jobs pause during the change-over, and its outgoing address changes.",
            "After this move the app stays there for 30 days.",
          ];
          if (!isInteractive()) {
            throw new ZinnectorError({
              message: "a move needs --yes when nobody is there to confirm",
              detail: facts.join(" "),
              remedy: `zinnector apps move ${app.name} ${to} --yes`,
            });
          }
          for (const fact of facts) log.plain(fact);
          if (!(await confirm(`move ${app.name} to ${city(to)}?`, false))) return;
        }
        const secrets = await moveSecrets(now.secrets_needed, Boolean(opts.secretsFromEnv));
        await api.post(path, {
          location: to,
          ...(now.secrets_needed.length ? { secrets } : {}),
        });
        const end = await waitForMove(api, app, city, 20);
        if (opts.json) return data(JSON.stringify(end, null, 2));
      },
    );

  apps
    .command("logs")
    .argument("<app>", "the app, by name, host or id")
    .description("the tail of an app's live output, per pod")
    .option("-n, --lines <n>", "how many lines per pod", "100")
    .option("--previous", "the output of the previous (crashed) container")
    .option("--release <n>", "what this release printed, kept for 30 days")
    .option("--part <part>", "with --release: failed, last or start")
    .option("-f, --follow", "keep printing new output as it is written, until Ctrl-C")
    .option("-s, --search <words>", "only lines with all these words, in any case")
    .option("--errors", "only lines that report a failure, with their stack traces")
    .option("--since <time>", "only lines from then on: 15m, 2h or 3d ago, or a date and time")
    .option("--until <time>", "only lines up to then, written like --since")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(
      async (
        ref: string,
        opts: {
          lines: string;
          previous?: boolean;
          release?: string;
          part?: string;
          follow?: boolean;
          search?: string;
          errors?: boolean;
          since?: string;
          until?: string;
          org?: string;
          json?: boolean;
        },
      ) => {
        const api = prof();
        const app = await resolveApp(api, ref, opts.org);
        if ((opts.follow || opts.previous) && opts.release)
          throw new ZinnectorError({
            message: "--release reads kept output, not the running container",
            remedy: `zinnector apps logs ${ref} --release ${opts.release}`,
          });
        if (opts.part && !opts.release)
          throw new ZinnectorError({
            message: "--part needs --release",
            remedy: `zinnector apps logs ${ref} --release <number> --part ${opts.part}`,
          });
        if (opts.follow) {
          if (opts.previous)
            throw new ZinnectorError({
              message: "--follow reads the running container, not the previous one",
              remedy: `zinnector apps logs ${ref} --follow`,
            });
          if (opts.since || opts.until)
            throw new ZinnectorError({
              message: "--follow prints new output, so --since and --until do not go with it",
              remedy: `zinnector apps logs ${ref} --follow`,
            });
          return followLogs(api, app, Number(opts.lines) || 100, Boolean(opts.json), {
            q: opts.search,
            errors: opts.errors,
          });
        }
        const res = await api.get<Logs>(`/v1/containers/${app.id}/logs`, {
          lines: Number(opts.lines) || 100,
          previous: opts.previous ? true : undefined,
          release: opts.release,
          part: opts.part,
          q: opts.search,
          errors: opts.errors ? true : undefined,
          since: opts.since,
          until: opts.until,
        });
        if (opts.json) return data(JSON.stringify(res, null, 2));
        const pods = res.pods ?? [];
        if (opts.release && pods.length === 0) {
          log.info(`no output of release ${opts.release} was kept for ${app.name}`);
          return;
        }
        if (pods.length === 0) {
          log.info(`no running pods for ${app.name} (${app.status})`);
          if (res.cause?.cause) log.dim(`  ${res.cause.cause}`);
          return;
        }
        for (const p of pods) {
          log.dim(`── ${p.pod}${p.restarts ? `  (${p.restarts} restarts)` : ""}`);
          data(p.text ?? "");
        }
        if (res.filter)
          log.dim(`${res.filter.matched_lines} of ${res.filter.searched_lines} lines read match`);
      },
    );

  const env = apps
    .command("env")
    .description("an app's environment: plain variables and write-only secrets");
  env
    .command("list", { isDefault: true })
    .argument("<app>", "the app, by name, host or id")
    .description("plain variables with values, secrets by name only")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { org?: string; json?: boolean }) => {
      const api = prof();
      const app = await fetchApp(api, ref, opts.org);
      if (opts.json)
        return data(
          JSON.stringify({ env: app.env ?? {}, secrets: app.secret_names ?? [] }, null, 2),
        );
      heading(`Environment — ${app.name}`);
      const rows = [
        ...Object.entries(app.env ?? {}).map(([k, v]) => [pc.bold(k), v]),
        ...(app.secret_names ?? []).map((k) => [pc.bold(k), pc.dim("(secret)")]),
      ];
      if (rows.length === 0) log.dim("  none set");
      else table(rows);
      log.plain("");
    });
  env
    .command("set")
    .argument("<app>", "the app, by name, host or id")
    .argument("<pairs...>", "KEY=value pairs")
    .description("set variables; --secret stores them write-only. The app restarts to pick them up")
    .option("--secret", "store as secrets (values are never shown again)")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, pairs: string[], opts: { secret?: boolean; org?: string }) => {
      const api = prof();
      const values = parsePairs(pairs);
      const app = await fetchApp(api, ref, opts.org);
      if (opts.secret) await api.put(`/v1/containers/${app.id}/secrets`, { set: values });
      else await patch(api, `/v1/containers/${app.id}`, { env: { ...(app.env ?? {}), ...values } });
      log.ok(
        `set ${Object.keys(values).join(", ")} on ${pc.bold(app.name)}${opts.secret ? " (secret)" : ""}`,
      );
    });
  env
    .command("unset")
    .argument("<app>", "the app, by name, host or id")
    .argument("<keys...>", "variable names")
    .description("remove variables or secrets")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, keys: string[], opts: { org?: string }) => {
      const api = prof();
      const app = await fetchApp(api, ref, opts.org);
      const plain = { ...(app.env ?? {}) };
      const secrets = keys.filter((k) => (app.secret_names ?? []).includes(k));
      let changed = false;
      for (const k of keys) {
        if (k in plain) {
          delete plain[k];
          changed = true;
        }
      }
      if (changed) await patch(api, `/v1/containers/${app.id}`, { env: plain });
      if (secrets.length) await api.put(`/v1/containers/${app.id}/secrets`, { remove: secrets });
      if (!changed && secrets.length === 0) {
        throw new ZinnectorError({
          message: `none of ${keys.join(", ")} is set`,
          remedy: `zinnector apps env ${app.name}`,
        });
      }
      log.ok(`removed ${keys.join(", ")} from ${pc.bold(app.name)}`);
    });

  const dom = apps.command("domains").description("an app's custom domains");
  dom
    .command("list", { isDefault: true })
    .argument("<app>", "the app, by name, host or id")
    .description("the app's address and custom domains")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, opts: { org?: string }) => {
      const app = await resolveApp(prof(), ref, opts.org);
      heading(`Domains — ${app.name}`);
      table([
        [pc.dim("built-in"), orDash(app.host)],
        ...(app.custom_domains ?? []).map((d) => [pc.dim("custom"), d]),
      ]);
      log.plain("");
    });
  dom
    .command("add")
    .argument("<app>", "the app, by name, host or id")
    .argument("<domain>", "e.g. app.example.com (point a CNAME at the target this command prints)")
    .description("attach a custom domain (paid plans)")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, domain: string, opts: { org?: string }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const next = [...new Set([...(app.custom_domains ?? []), domain.toLowerCase()])];
      await patch(api, `/v1/containers/${app.id}`, { custom_domains: next });
      log.ok(`${domain} added to ${pc.bold(app.name)}`);
      log.step(
        `point a CNAME for ${domain} at ${app.domain_target ?? "the target shown on the app page"}`,
      );
    });
  dom
    .command("rm")
    .argument("<app>", "the app, by name, host or id")
    .argument("<domain>", "the custom domain to remove")
    .description("detach a custom domain")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, domain: string, opts: { org?: string }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const next = (app.custom_domains ?? []).filter((d) => d !== domain.toLowerCase());
      await patch(api, `/v1/containers/${app.id}`, { custom_domains: next });
      log.ok(`${domain} removed from ${pc.bold(app.name)}`);
    });

  // A preview app per pull request.
  const prev = apps
    .command("previews")
    .description("preview apps, one per pull request: list them, turn them on or off");
  prev
    .command("list", { isDefault: true })
    .argument("<app>", "the production app, by name, host or id")
    .description("the app's open pull request previews and their addresses")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { org?: string; json?: boolean }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const rows = previewsOf(app, (await listApps(api, opts.org)).results ?? []);
      if (opts.json) return data(JSON.stringify(rows, null, 2));
      heading(`Previews — ${app.name}`, app.pr_previews === false ? "off" : "on");
      if (rows.length === 0) {
        log.plain("");
        log.info(
          app.pr_previews === false
            ? "previews are off: zinnector apps previews on " + app.name
            : "no open pull request previews",
        );
        log.dim(
          "  a pull request against the app's branch builds its own preview app (paid plans)",
        );
        log.plain("");
        return;
      }
      table(
        rows.map((a) => [
          pc.bold(`#${a.preview?.pr ?? "?"}`),
          statusChip(a.status),
          (a.preview?.sha ?? "").slice(0, 7) || pc.dim("—"),
          liveUrl(a),
        ]),
        { head: ["pull request", "status", "commit", "address"] },
      );
      log.plain("");
    });
  for (const [verb, on] of [
    ["on", true],
    ["off", false],
  ] as const) {
    prev
      .command(verb)
      .argument("<app>", "the production app, by name, host or id")
      .description(
        on
          ? "build a preview app for every pull request (the default)"
          : "stop building previews and remove the open preview apps now",
      )
      .option("--org <id>", "the organisation (default: the key's own)")
      .action(async (ref: string, opts: { org?: string }) => {
        const api = prof();
        const app = await resolveApp(api, ref, opts.org);
        await patch(api, `/v1/containers/${app.id}`, { pr_previews: on });
        log.ok(`pull request previews ${on ? "on" : "off"} for ${pc.bold(app.name)}`);
      });
  }

  const dbc = apps
    .command("db")
    .description("managed databases for an app: list them, attach one, detach it");
  dbc
    .command("list", { isDefault: true })
    .description("the account's managed databases (attach one with: zinnector apps db add)")
    .option("--json", "machine-readable output")
    .action(async (opts: { json?: boolean }) => {
      const rows = await listDatabases(prof());
      if (opts.json) return data(JSON.stringify(rows, null, 2));
      heading("Managed databases", String(rows.length));
      if (rows.length === 0) {
        log.plain("");
        log.info(`no managed database yet: buy one at ${DATABASES_URL}`);
        log.plain("");
        return;
      }
      table(
        rows.map((d) => [
          pc.bold(d.label),
          d.engine_label ?? d.engine,
          statusChip(d.status),
          d.host ? `${d.host}:${d.port}` : pc.dim("—"),
        ]),
        { head: ["name", "engine", "status", "address"] },
      );
      log.plain("");
    });
  dbc
    .command("add")
    .argument("<app>", "the app, by name, host or id")
    .argument("[database]", "the database, by name or id (default: your only PostgreSQL one)")
    .description(
      "attach a managed PostgreSQL, MySQL or Redis database: opens it to your apps, stores the connection string as a secret and ships the CA. The app restarts to pick it up",
    )
    .option(
      "--as <NAME>",
      "the secret's name in the app (default: REDIS_URL for Redis, else DATABASE_URL)",
    )
    .option(
      "--replace",
      "replace a secret that already uses the name; its old value is kept and comes back on `apps db remove`",
    )
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(
      async (
        ref: string,
        dbRef: string | undefined,
        opts: { as?: string; replace?: boolean; org?: string; json?: boolean },
      ) => {
        const api = prof();
        const app = await resolveApp(api, ref, opts.org);
        const db = pickDatabase(await listDatabases(api), dbRef, app.name);
        const res = await api.post<{
          env_name: string;
          allowed_addresses: string[];
          replaced?: boolean;
        }>(`/v1/containers/${app.id}/databases`, {
          database_id: db.id,
          ...(opts.as ? { env_name: opts.as } : {}),
          ...(opts.replace ? { replace_existing: true } : {}),
        });
        if (opts.json) return data(JSON.stringify(res, null, 2));
        log.ok(
          `${pc.bold(db.label)} attached to ${pc.bold(app.name)} as ${pc.bold(res.env_name)} (secret)`,
        );
        log.dim(
          `  allowed from ${res.allowed_addresses.join(", ")}; the app restarts to pick it up`,
        );
        if (res.replaced) {
          log.dim(
            `  the old value of ${res.env_name} is kept: zinnector apps db remove puts it back`,
          );
        }
      },
    );

  dbc
    .command("remove")
    .argument("<app>", "the app, by name, host or id")
    .argument("<database>", "the attached database, by name or id")
    .description(
      "detach a managed database from an app: removes its connection string and, when no other app uses it, closes it to your apps. The database and its data are kept. The app restarts",
    )
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (ref: string, dbRef: string, opts: { org?: string; json?: boolean }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const { databases } = await api.get<{
        databases: { database_id: string; label: string }[];
      }>(`/v1/containers/${app.id}/databases`);
      const want = dbRef.toLowerCase();
      const hit = databases.find((d) => d.database_id === dbRef || d.label.toLowerCase() === want);
      if (!hit) {
        throw new ZinnectorError({
          message: `${dbRef} is not attached to ${app.name}`,
          remedy: databases.length
            ? `attached: ${[...new Set(databases.map((d) => d.label))].join(", ")}`
            : `nothing is attached: zinnector apps db add ${app.name}`,
        });
      }
      const res = await api.del<{ env_names: string[]; restored_env_names?: string[] }>(
        `/v1/containers/${app.id}/databases/${hit.database_id}`,
      );
      if (opts.json) return data(JSON.stringify(res, null, 2));
      log.ok(
        `${pc.bold(hit.label)} detached from ${pc.bold(app.name)}: ${res.env_names.join(", ")} removed`,
      );
      if (res.restored_env_names?.length) {
        log.dim(`  the earlier value is used again for ${res.restored_env_names.join(", ")}`);
      }
      log.dim("  the database and its data are kept; the app restarts");
    });

  apps
    .command("diagnose")
    .argument("<app>", "the app, by name, host or id")
    .description("why the newest build or run failed, and the steps to fix it")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("--json", "machine-readable output")
    .action(async (ref: string, opts: { org?: string; json?: boolean }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const res = await api.get<Record<string, unknown>>(`/v1/containers/${app.id}/diagnosis`);
      data(JSON.stringify(res, null, 2));
      if (!opts.json)
        log.dim(`  more in the dashboard: https://app.zinndigital.com/deploy/${app.id}`);
    });

  apps
    .command("usage")
    .argument("<app>", "the app, by name, host or id")
    .description("this month's metered usage against the plan's limits")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, opts: { org?: string }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      data(JSON.stringify(await api.get(`/v1/containers/${app.id}/usage`), null, 2));
    });

  apps
    .command("live")
    .argument("<app>", "the app, by name, host or id")
    .description("live updates: show, turn on or off, replace the key, or send one")
    .option("--on", "turn live updates on (the app restarts once)")
    .option("--off", "turn live updates off (the app restarts once)")
    .option("--new-key", "replace the app's send key (the app restarts once)")
    .option("--send <name>", "tell every open page that this name changed; everyone can read it")
    .option("--org <id>", "the organisation (default: the key's own)")
    .action(async (ref: string, opts: LiveOptions) => {
      const change = liveChange(opts);
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      const path = `/v1/containers/${app.id}/live`;
      if (opts.send) {
        await api.post(`${path}/messages`, { name: opts.send });
        log.ok(`sent ${pc.bold(opts.send)} to every open page of ${pc.bold(app.name)}`);
        return;
      }
      const live = change ? await patch(api, path, change) : await api.get(path);
      data(JSON.stringify(live, null, 2));
    });

  apps
    .command("delete")
    .argument("<app>", "the app, by name, host or id")
    .description("delete an app and everything it runs")
    .option("--org <id>", "the organisation (default: the key's own)")
    .option("-y, --yes", "do not ask")
    .action(async (ref: string, opts: { org?: string; yes?: boolean }) => {
      const api = prof();
      const app = await resolveApp(api, ref, opts.org);
      if (!opts.yes) {
        if (!isInteractive()) {
          throw new ZinnectorError({
            message: "deleting an app needs --yes when nobody is there to confirm",
            remedy: `zinnector apps delete ${app.name} --yes`,
          });
        }
        if (!(await confirm(`delete ${app.name} (${liveUrl(app)})?`, false))) return;
      }
      try {
        await api.del(`/v1/containers/${app.id}`);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
      log.ok(`${pc.bold(app.name)} deleted`);
    });
}
