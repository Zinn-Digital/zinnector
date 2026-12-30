// ── `zinn` — the Zinn® Deploy app CLI ───────────────────────────
//
// A second binary in the `zinnector` package: the same sign-in, profiles and API client, aimed at
// container apps instead of WordPress sites.
//
//   zinn deploy [dir]   build the directory's pushed git branch and release it
//                       (signed out: a 24-hour trial with a claim link)
//   zinn dev [dir]      run it locally with the live app's environment
//                       (--db: and its managed database, opened to this computer)
//
// ⛔ A build clones the PUBLIC https remote at the pushed branch (`POST /v1/containers/{id}/builds`)
// — it never sees the working tree. So deploy refuses uncommitted or unpushed work rather than
// silently releasing something other than what is on disk.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { Command } from "commander";

import { ZinnApi, sleep } from "../lib/api.js";
import { listDatabases, pickDatabase } from "../commands/apps.js";
import { readKeyOrgId, registerAuth } from "../commands/auth.js";
import { ApiError, ZinnectorError } from "../lib/errors.js";
import { currentBranch, dirtyPaths, git, originUrl } from "../lib/git.js";
import { heading, log, pc } from "../lib/ui.js";
import { LINK, packSummary, readLink, uploadAndBuild, writeLink } from "../lib/upload.js";
import { VERSION } from "../version.js";
import {
  appName,
  blockingChanges,
  buildFinished,
  cloneUrl,
  devPlan,
  dotenv,
  missingSecrets,
} from "./core.js";
import { CONTAINER_CA, openDatabase, type DevDatabase } from "./devdb.js";

interface ContainerApp {
  id: string;
  name: string;
  host: string;
  port: number;
  status: string;
  env: Record<string, string>;
  secret_names: string[];
}

interface ContainerBuild {
  id: string;
  number: number;
  status: string;
  detail: string;
  failure_code?: string | null;
  log_tail?: string;
}

/** `startDeployTrial` / `getDeployTrialStatus` (spec `DeployTrialStarted`, `DeployTrialStatus`). */
interface DeployTrial {
  app_id: string;
  name: string;
  url: string;
  status: string;
  build_status: string;
  failure_code?: string;
  failure_file?: string;
  expires_at: string | null;
  claim_token?: string;
  claim_url?: string;
}

/**
 * The signed-in client, or `null` when this machine has no credential at all.
 *
 * Only "not signed in" with no `--profile` named means "nobody": a profile that is missing, or a
 * key that is set, still goes the signed-in way and keeps its own error.
 */
function signedInApi(profile: string | undefined): ZinnApi | null {
  try {
    return ZinnApi.fromEnv(profile);
  } catch (err) {
    if (!profile && err instanceof ZinnectorError && err.message === "you are not signed in") {
      return null;
    }
    throw err;
  }
}

/**
 * `zinn deploy` with nobody signed in: `POST /v1/public/deploy/trial` builds the
 * pushed public repository for 24 hours, then this prints the live address and the claim link.
 *
 * ⛔ The claim token is shown once (the engine keeps only its hash), so the link is printed the
 * moment the trial starts, before the build wait: Ctrl+C during the build must not lose it.
 */
async function deployTrial(dir: string, upload: boolean | undefined): Promise<void> {
  const signIn =
    "npx @zinn-digital/zinn login   (then the deploy uploads folders and keeps the app)";
  if (upload) {
    throw new ZinnectorError({
      message: "uploading a folder needs an account",
      detail: "With no account, zinn deploy builds your pushed public git repository for 24 hours.",
      remedy: signIn,
    });
  }
  let src: { url: string; ref: string };
  try {
    src = await pushedSource(dir);
  } catch (err) {
    if (!(err instanceof ZinnectorError)) throw err;
    throw new ZinnectorError({
      message: `you are not signed in, and ${err.message}`,
      detail:
        "With no account, zinn deploy builds your pushed public git repository for 24 hours and gives you a link to keep it. Signed in, it can upload the folder instead.",
      remedy: `${err.remedy}   or: ${signIn}`,
    });
  }
  const api = ZinnApi.anonymous();
  heading("zinn deploy (trial, no account)", `${src.url} @ ${src.ref}`);
  // noRetry: a retried POST after a lost answer would start a second trial and a second token.
  const started = await api.post<DeployTrial>(
    "/v1/public/deploy/trial",
    { git_url: src.url, git_ref: src.ref },
    { noRetry: true, timeoutMs: 60_000 },
  );
  const claim = started.claim_url ?? "";
  log.ok(`trial app ${pc.bold(started.name)} started, live for 24 hours`);
  log.step(`keep it: open ${pc.cyan(claim)} signed in (free account)`);
  let trialNow: DeployTrial = started;
  let last = started.build_status;
  if (last) log.step(`build ${last}`);
  const token = started.claim_token ?? "";
  while (!buildFinished(trialNow.build_status)) {
    await sleep(3000);
    trialNow = await api.post<DeployTrial>(
      "/v1/public/deploy/trial/status",
      { claim_token: token },
      { timeoutMs: 30_000 },
    );
    if (trialNow.build_status !== last) log.step(`build ${trialNow.build_status}`);
    last = trialNow.build_status;
  }
  if (trialNow.build_status === "failed") {
    throw new ZinnectorError({
      message: "the trial build failed",
      detail: `${trialFailure(trialNow)}Claim the app to read the build log: ${claim}`,
      remedy: "fix it, push, and run zinn deploy again",
    });
  }
  trialNow = await waitForTrial(api, token, trialNow);
  if (trialNow.status === "failed" || (isStarting(trialNow) && trialNow.failure_code)) {
    throw trialCrash(trialNow, claim);
  }
  if (isStarting(trialNow)) {
    log.step(`built, and still starting: ${pc.cyan(trialNow.url)} (open it in a minute)`);
  } else {
    log.ok(`built and released: ${pc.cyan(trialNow.url)}`);
  }
  const until = trialNow.expires_at ? ` before ${trialNow.expires_at}` : "";
  log.step(`it is deleted${until} unless you claim it: ${pc.cyan(claim)}`);
}

/** How long a built trial app may take to answer before the command stops waiting for it. */
const TRIAL_START_MS = 180_000;

const isStarting = (trial: DeployTrial): boolean =>
  trial.status === "created" || trial.status === "deploying";

/**
 * A finished build is not a running app: wait until the app runs, or until it is clear that it
 * will not. An image that needs root rights never starts here, so that one ends the wait at once;
 * any other crash may still pass (a database that comes up a moment later), so it gets the time.
 */
async function waitForTrial(api: ZinnApi, token: string, built: DeployTrial): Promise<DeployTrial> {
  let now = built;
  const until = Date.now() + TRIAL_START_MS;
  if (isStarting(now)) log.step("built, starting the app");
  while (isStarting(now) && now.failure_code !== "needs_root" && Date.now() < until) {
    await sleep(3000);
    now = await api.post<DeployTrial>(
      "/v1/public/deploy/trial/status",
      { claim_token: token },
      { timeoutMs: 30_000 },
    );
  }
  return now;
}

/** The error of a trial app that was built and does not run: what is wrong and what to do. */
function trialCrash(trial: DeployTrial, claim: string): ZinnectorError {
  if (trial.failure_code === "needs_root") {
    return new ZinnectorError({
      message: "the app was built, but its image has to start as root",
      detail: `Apps here run as a normal user, never as root, so it stopped. Your trial app: ${claim}`,
      remedy:
        "use an image that runs as a normal user (for nginx: nginxinc/nginx-unprivileged, port 8080), or add a USER line to your Dockerfile, give that user the folders your app writes to and listen on a port above 1024. Then push and run zinn deploy again",
    });
  }
  return new ZinnectorError({
    message: "the app was built, but it does not stay running",
    detail: `${trialFailure(trial)}Claim the app to read what it printed: ${claim}`,
    remedy: "fix it, push, and run zinn deploy again",
  });
}

/** The named cause of a failed trial build or start as the start of a sentence list, or empty. */
function trialFailure(trial: DeployTrial): string {
  if (!trial.failure_code) return "";
  if (trial.failure_code === "unknown_stack")
    return "Nothing at the root of the repository names a language we build by ourselves: add a Dockerfile. ";
  const file = trial.failure_file ? ` (${trial.failure_file})` : "";
  return `Reason: ${trial.failure_code.replaceAll("_", " ")}${file}. `;
}

function needLink(dir: string): never {
  throw new ZinnectorError({
    message: `${dir} is not linked to a Zinn Deploy app yet`,
    remedy: "zinn deploy   (the first deploy creates the app and links this directory)",
  });
}

async function pushedSource(dir: string): Promise<{ url: string; ref: string }> {
  const remote = await originUrl(dir);
  const url = remote ? cloneUrl(remote) : null;
  if (!url) {
    throw new ZinnectorError({
      message: "this directory has no public https git remote called origin",
      detail: "Zinn Deploy builds from your pushed git repository, so it needs one.",
      remedy:
        "git remote add origin https://github.com/<you>/<repo>.git && git push -u origin HEAD",
    });
  }
  const dirty = blockingChanges(await dirtyPaths(dir));
  if (dirty.length) {
    throw new ZinnectorError({
      message: `${dirty.length} uncommitted change(s) would not be deployed`,
      remedy: 'git add -A && git commit -m "…" && git push',
    });
  }
  const ref = await currentBranch(dir);
  const ahead = await git(["rev-list", "--count", `@{u}..HEAD`], dir, 15_000);
  if (ahead.code !== 0 || ahead.stdout.trim() !== "0") {
    throw new ZinnectorError({
      message: `branch ${ref} has commits that are not pushed`,
      remedy: "git push",
    });
  }
  return { url, ref };
}

async function createApp(
  api: ZinnApi,
  name: string,
  plan: string,
  asked: string | undefined,
): Promise<ContainerApp> {
  // A key's reach includes the organisations under its own, so the platform will not pick one.
  // The key itself belongs to exactly one: the app goes there unless `--org` says otherwise.
  const org = asked ?? (api.isPerson ? undefined : await readKeyOrgId(api));
  const path = org ? `/v1/containers?org_id=${encodeURIComponent(org)}` : "/v1/containers";
  try {
    return await api.post<ContainerApp>(path, { name, plan });
  } catch (err) {
    // The key's own organisation was named and still refused: this key may not create apps.
    if (!asked && org && err instanceof ApiError && err.status === 404) {
      throw new ZinnectorError({
        message: "this API key may not create apps in its own organisation",
        detail: `The key belongs to ${org}.`,
        remedy: "use a key that may manage deployments, or name another one with --org <org id>",
      });
    }
    // Someone who reaches several organisations cannot create without naming one, and the
    // platform answers that with the same 404 as a wrong id: say what actually helps.
    if (!org && err instanceof ApiError && err.status === 404) {
      throw new ZinnectorError({
        message: "say which organisation the new app belongs to",
        detail: "Your sign-in reaches more than one organisation, or none that may create apps.",
        remedy: "zinn deploy --org <org id>   (npx @zinn-digital/zinn whoami lists yours)",
      });
    }
    throw err;
  }
}

async function deploy(
  dirArg: string,
  opts: { profile?: string; plan: string; app?: string; org?: string; upload?: boolean },
): Promise<void> {
  const dir = resolve(dirArg);
  const signedIn = opts.app || opts.org ? ZinnApi.fromEnv(opts.profile) : signedInApi(opts.profile);
  if (!signedIn) {
    await deployTrial(dir, opts.upload);
    return;
  }
  const api = signedIn;
  // No pushed git needed. A folder with no public origin, uncommitted
  // or unpushed work is uploaded as it is on disk instead of refused; `--upload` always uploads.
  let src: { url: string; ref: string } | null = null;
  let why = "";
  if (!opts.upload) {
    try {
      src = await pushedSource(dir);
    } catch (err) {
      if (!(err instanceof ZinnectorError)) throw err;
      why = err.message;
    }
  }
  let link = opts.app ? null : await readLink(dir);
  heading("zinn deploy", src ? `${src.url} @ ${src.ref}` : `${dir} (uploaded)`);
  if (why) log.dim(`  ${why}: uploading the folder as it is on disk`);
  if (!link && opts.app) {
    const appId = encodeURIComponent(opts.app);
    const app = await api.get<ContainerApp>(`/v1/containers/${appId}`);
    link = { app_id: app.id, name: app.name, host: app.host };
    await writeLink(dir, link);
    log.ok(`linked this directory to ${pc.bold(app.name)} (${LINK})`);
  }
  if (!link) {
    const app = await createApp(api, appName(dir), opts.plan, opts.org);
    link = { app_id: app.id, name: app.name, host: app.host };
    await writeLink(dir, link);
    log.ok(`created ${pc.bold(app.name)} and linked this directory (${LINK})`);
  }
  let build: ContainerBuild;
  if (src) {
    build = await api.post<ContainerBuild>(`/v1/containers/${link.app_id}/builds`, {
      git_url: src.url,
      git_ref: src.ref,
      dockerfile: "zinn:auto",
      deploy: true,
    });
  } else {
    const up = await uploadAndBuild<ContainerBuild>(api, link.app_id, dir);
    for (const line of packSummary(up.plan, up.bytes)) log.step(line);
    build = up.build;
  }
  log.step(`build #${build.number} ${build.status}`);
  let last = build.status;
  while (!buildFinished(build.status)) {
    await sleep(3000);
    build = await api.get<ContainerBuild>(`/v1/containers/${link.app_id}/builds/${build.id}`);
    if (build.status !== last) log.step(`build #${build.number} ${build.status}`);
    last = build.status;
  }
  if (build.status === "failed") {
    if (build.log_tail) log.dim(build.log_tail);
    throw new ZinnectorError({
      message: `build #${build.number} failed${build.failure_code ? ` (${build.failure_code})` : ""}: ${build.detail}`,
      remedy: `fix it and run zinn deploy again — the full log is in your dashboard`,
    });
  }
  log.ok(`built and released — ${pc.cyan(`https://${link.host}`)}`);
}

async function readScripts(dir: string): Promise<Record<string, string> | null> {
  try {
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    return pkg.scripts ?? {};
  } catch {
    return null;
  }
}

function run(
  cmd: string,
  args: string[],
  dir: string,
  env: NodeJS.ProcessEnv,
  shell = process.platform === "win32",
): Promise<number> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd: dir, env, stdio: "inherit", shell });
    // Ctrl+C reaches the app too. We outlive it, so what `--db` opened is closed again.
    const onInt = (): void => {};
    const onTerm = (): void => void child.kill("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    const end = (code: number): void => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      done(code);
    };
    child.on("exit", (code) => end(code ?? 1));
    child.on("error", () => end(127));
  });
}

async function dev(
  dirArg: string,
  opts: { profile?: string; cmd?: string; printEnv?: boolean; db?: string | boolean },
): Promise<void> {
  const dir = resolve(dirArg);
  const link = (await readLink(dir)) ?? needLink(dir);
  const api = ZinnApi.fromEnv(opts.profile);
  const app = await api.get<ContainerApp>(`/v1/containers/${link.app_id}`);
  if (opts.printEnv) {
    process.stdout.write(dotenv(app.env));
    return;
  }
  heading("zinn dev", `${app.name} — environment of https://${app.host}`);
  let database: DevDatabase | null = null;
  const local: NodeJS.ProcessEnv = { ...process.env };
  if (opts.db) {
    const ref = typeof opts.db === "string" ? opts.db : undefined;
    const db = pickDatabase(await listDatabases(api), ref, app.name, {
      buy: "zinn dev --db",
      choose: "zinn dev --db",
    });
    log.step(`opening ${pc.bold(db.label)} to this computer`);
    database = await openDatabase(api, db, dir);
    local["DATABASE_URL"] = database.dsn(database.caFile);
    log.warn(
      `DATABASE_URL is the LIVE database ${pc.bold(db.label)}: what the app writes here is real. ` +
        `Open to ${database.addresses.join(", ")} until the app stops`,
    );
  }
  try {
    process.exitCode = await runLocally(dir, app, local, opts.cmd, database);
  } finally {
    await database?.close();
  }
}

async function runLocally(
  dir: string,
  app: ContainerApp,
  local: NodeJS.ProcessEnv,
  cmd: string | undefined,
  database: DevDatabase | null,
): Promise<number> {
  const missing = missingSecrets(app.secret_names, local);
  for (const name of missing) {
    log.warn(
      `secret ${pc.bold(name)} is set on the live app; its value is never sent back — export it here` +
        (name === "DATABASE_URL" ? ", or run zinn dev --db" : ""),
    );
  }
  const env: NodeJS.ProcessEnv = { ...local, ...app.env, PORT: String(app.port) };
  if (database) {
    env["DATABASE_URL"] = local["DATABASE_URL"];
    env["PGSSLROOTCERT"] = database.caFile;
  }
  const plan = devPlan({
    command: cmd,
    hasDockerfile: existsSync(join(dir, "Dockerfile")),
    packageScripts: await readScripts(dir),
    port: app.port,
  });
  let code: number;
  if (plan.kind === "npm") {
    log.step(`npm run ${plan.script}  ${pc.dim(`(PORT=${app.port})`)}`);
    code = await run("npm", ["run", plan.script], dir, env);
  } else if (plan.kind === "command") {
    log.step(plan.command);
    code = await run(plan.command, [], dir, env, true);
  } else if (plan.kind === "docker") {
    const envFile = join(dir, ".zinn", "dev.env");
    await mkdir(join(dir, ".zinn"), { recursive: true });
    await writeFile(envFile, dotenv({ ...app.env, PORT: String(app.port) }), { mode: 0o600 });
    const tag = `zinn-dev-${appName(dir)}`;
    log.step(`docker build -t ${tag} .`);
    code = await run("docker", ["build", "-t", tag, "."], dir, process.env);
    if (code === 0) {
      const names = new Set(app.secret_names.filter((n) => !missing.includes(n)));
      if (database) {
        names.add("DATABASE_URL");
        local["DATABASE_URL"] = database.dsn(CONTAINER_CA);
      }
      const pass = [...names].flatMap((n) => ["-e", n]);
      if (database) {
        pass.push("-e", `PGSSLROOTCERT=${CONTAINER_CA}`);
        pass.push("-v", `${database.caFile}:${CONTAINER_CA}:ro`);
      }
      log.step(`docker run on http://localhost:${plan.port}`);
      code = await run(
        "docker",
        ["run", "--rm", "-p", `${plan.port}:${plan.port}`, "--env-file", envFile, ...pass, tag],
        dir,
        local,
      );
    }
  } else {
    throw new ZinnectorError({
      message: "no way to run this directory was found (no package.json script, no Dockerfile)",
      remedy: 'zinn dev --cmd "python app.py"',
    });
  }
  return code;
}

export function buildZinnProgram(): Command {
  const program = new Command();
  program
    .name("zinn")
    .description("Zinn Deploy — ship the app your AI coder wrote, and run it locally")
    .version(VERSION, "-V, --version", "print the version")
    .option("--profile <name>", "use a named credential profile")
    .showHelpAfterError(pc.dim("(run `zinn --help`)"));

  registerAuth(program);

  program
    .command("deploy")
    .description(
      "build the directory's pushed git branch, or upload the folder when it has none, and release it (creates the app on first run; signed out, a 24-hour trial with a link to keep it)",
    )
    .argument("[dir]", "project directory", ".")
    .option("--plan <plan>", "plan for a NEW app", "ctr_free")
    .option("--app <id>", "link this directory to an app you already have, instead of a new one")
    .option(
      "--org <id>",
      "organisation for a NEW app, when your key reaches more than one (zinn whoami)",
    )
    .option("--upload", "upload the folder as it is on disk, even when it has a pushed git branch")
    .action(
      async (dir: string, o: { plan: string; app?: string; org?: string; upload?: boolean }) => {
        await deploy(dir, {
          upload: o.upload,
          profile: program.opts()["profile"],
          plan: o.plan,
          app: o.app,
          org: o.org,
        });
      },
    );

  program
    .command("dev")
    .description("run the app locally with the live app's environment variables")
    .argument("[dir]", "project directory", ".")
    .option(
      "--cmd <command>",
      "the command that starts the app (otherwise npm run dev/start, or the Dockerfile)",
    )
    .option("--print-env", "print the live app's plain environment as a .env file and exit")
    .option(
      "--db [database]",
      "also use the live managed PostgreSQL database, by name or id (default: your only one): sets DATABASE_URL and opens the database to this computer until the app stops",
    )
    .action(async (dir: string, o: { cmd?: string; printEnv?: boolean; db?: string | boolean }) => {
      await dev(dir, {
        profile: program.opts()["profile"],
        cmd: o.cmd,
        printEnv: o.printEnv,
        db: o.db,
      });
    });

  return program;
}
