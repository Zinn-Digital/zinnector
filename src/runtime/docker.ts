import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { ZinnectorError } from "../lib/errors.js";
import { log, pc, spinner } from "../lib/ui.js";
import { detectProject, mountPlan } from "../lib/detect.js";
import type {
  Runtime,
  RuntimeAvailability,
  RuntimeHandle,
  RuntimeProbe,
  StartOptions,
} from "./index.js";

/**
 * The Docker runtime — real php-fpm and a real MariaDB.
 *
 * This exists because the Playground runtime, for all its convenience, is PHP
 * compiled to WebAssembly. When the thing you actually need to test is a native
 * extension, or a MySQL behaviour, or anything where "close enough" is not an
 * answer, WASM is the wrong instrument and saying so is more useful than
 * pretending otherwise.
 *
 * ⛔ Every PHP version below is a tag that was verified to exist on Docker Hub
 * rather than assumed (CLAUDE.md §2.2): `wordpress:php7.4-apache` through
 * `wordpress:php8.5-apache`. Playground additionally offers 5.2, which the
 * official images do not — `phpSupport()` reports that difference instead of
 * failing at `docker compose up` with a manifest error nobody can read.
 */

const DOCKER_PHP = ["8.5", "8.4", "8.3", "8.2", "8.1", "8.0", "7.4"];
const DB_IMAGE = "mariadb:11";

export class DockerRuntime implements Runtime {
  readonly name = "docker" as const;
  readonly label = "Docker Compose (native PHP + MariaDB)";

  async available(): Promise<RuntimeAvailability> {
    const version = await capture("docker", ["--version"]);
    if (version.code !== 0) {
      return {
        ok: false,
        reason: "docker is not installed, or not on your PATH",
        remedy: "zinnector dev --runtime playground",
      };
    }
    const compose = await capture("docker", ["compose", "version"]);
    if (compose.code !== 0) {
      return {
        ok: false,
        reason: "docker is installed but the compose plugin is not",
        remedy: "docker compose version",
      };
    }
    // ⛔ `docker --version` answers from the CLI binary and says NOTHING about
    // whether a daemon is running — the classic adjacent-question instrument
    // (CLAUDE.md §2.54). `docker info` is the one that needs the daemon.
    const info = await capture("docker", ["info", "--format", "{{.ServerVersion}}"], 20_000);
    if (info.code !== 0) {
      return {
        ok: false,
        reason: "the docker daemon is not reachable",
        remedy: "zinnector dev --runtime playground",
      };
    }
    return { ok: true };
  }

  /** Nothing to install: either Docker is there or the user installs Docker. */
  async ensure(): Promise<void> {
    const a = await this.available();
    if (a.ok) return;
    throw new ZinnectorError({
      message: a.reason ?? "the docker runtime is not available",
      detail:
        "The Playground runtime needs none of this — it runs PHP inside Node and is the default for exactly this reason.",
      remedy: a.remedy ?? "zinnector dev --runtime playground",
    });
  }

  /** Which PHP versions this runtime can actually produce. */
  phpSupport(php: string): { ok: boolean; detail?: string } {
    const wanted = php.split(".").slice(0, 2).join(".");
    if (DOCKER_PHP.includes(wanted)) return { ok: true };
    return {
      ok: false,
      detail: `The official WordPress images cover PHP ${DOCKER_PHP.at(-1)}–${DOCKER_PHP[0]}. The Playground runtime additionally offers 5.2.`,
    };
  }

  async start(opts: StartOptions): Promise<RuntimeHandle> {
    await this.ensure();
    const support = this.phpSupport(opts.php);
    if (!support.ok) {
      throw new ZinnectorError({
        message: `the docker runtime cannot run php ${opts.php}`,
        detail: support.detail,
        remedy: `zinnector dev --runtime playground --php ${opts.php}`,
      });
    }

    const dir = this.writeCompose(opts);
    const spin = spinner("starting containers (first run pulls the images)");
    const up = await capture(
      "docker",
      [
        "compose",
        "-f",
        join(dir, "docker-compose.yml"),
        "-p",
        projectName(opts.dir),
        "up",
        "-d",
        "--wait",
      ],
      600_000,
    );
    if (up.code !== 0) {
      spin.fail("the containers did not start");
      throw new ZinnectorError({
        message: "docker compose could not start the local site",
        detail: up.stderr.trim().slice(0, 800) || `docker compose exited ${up.code}.`,
        remedy: `docker compose -f ${join(dir, "docker-compose.yml")} logs`,
      });
    }
    spin.succeed("containers running");

    const url = `http://127.0.0.1:${opts.port}`;
    await this.installWordPress(dir, opts, url);
    return {
      url,
      loginHint: `${url}/wp-admin  (admin / admin)`,
      wait: () =>
        // The containers are detached, so "wait" means "wait until the user
        // stops us", not "wait for a process". Resolving immediately would
        // make `dev` exit and tear the site down a second after printing it.
        new Promise<number>(() => {
          /* held open by the caller's signal handlers */
        }),
      stop: async () => {
        await capture(
          "docker",
          ["compose", "-f", join(dir, "docker-compose.yml"), "-p", projectName(opts.dir), "down"],
          120_000,
        );
      },
    };
  }

  async probe(opts: Omit<StartOptions, "login" | "verbose">): Promise<RuntimeProbe> {
    const result: RuntimeProbe = {
      php: null,
      extensions: [],
      extensionsKnown: false,
      wordpress: detectProject(opts.dir).wordpressVersion,
    };
    const a = await this.available();
    if (!a.ok) return result;

    const support = this.phpSupport(opts.php);
    if (!support.ok) return result;

    // A one-shot container is enough to read a version, and it costs seconds
    // rather than the minute a full compose bring-up takes. Ask the RUNTIME
    // what it is, never the tag we asked for.
    const image = `wordpress:php${opts.php.split(".").slice(0, 2).join(".")}-apache`;
    const v = await capture(
      "docker",
      ["run", "--rm", image, "php", "-r", "echo PHP_VERSION;"],
      300_000,
    );
    if (v.code === 0 && v.stdout.trim()) result.php = v.stdout.trim();

    const m = await capture("docker", ["run", "--rm", image, "php", "-m"], 300_000);
    if (m.code === 0) {
      result.extensions = m.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("[") && !s.includes(" "));
      result.extensionsKnown = result.extensions.length > 0;
    }
    return result;
  }

  /**
   * Install WordPress, once, so the Docker runtime matches the Playground one.
   *
   * `wp core is-installed` is asked FIRST and its exit code is the answer: a
   * re-run must not wipe the developer's database. Failure here is reported and
   * not fatal — the containers really are up, and landing on the install wizard
   * is a worse outcome than a broken promise but not a broken site.
   */
  private async installWordPress(dir: string, opts: StartOptions, url: string): Promise<void> {
    const compose = ["compose", "-f", join(dir, "docker-compose.yml"), "-p", projectName(opts.dir)];
    const wp = (args: string[]) =>
      capture("docker", [...compose, "run", "--rm", "wpcli", "wp", ...args], 300_000);

    const installed = await wp(["core", "is-installed"]);
    if (installed.code === 0) return;

    // ⭐ W43-95 — the site's OWN database, if `zinnector pull` brought one down. A
    // developer given one site pulls it and then wants to look at their change against the
    // real content; installing a blank WordPress over a dump that is sitting in the project
    // root is the version of this feature that produces a producer with nothing consuming
    // it (§2.38). Importing is tried FIRST and a blank install is the fallback.
    if (await this.importDatabase(dir, opts, url)) return;

    const spin = spinner("installing WordPress");
    const res = await wp([
      "core",
      "install",
      `--url=${url}`,
      "--title=Local development site",
      "--admin_user=admin",
      "--admin_password=admin",
      "--admin_email=dev@localhost.test",
      "--skip-email",
    ]);
    if (res.code !== 0) {
      spin.fail("WordPress could not be installed automatically");
      log.dim(
        `  ${(res.stderr || res.stdout).trim().split("\n").slice(-2).join(" ").slice(0, 200)}`,
      );
      log.dim(`  The containers are running — finish setup at ${url}`);
      return;
    }
    spin.succeed("WordPress installed  admin / admin");
  }

  /**
   * Import `database.sql` — the live site's database, as `zinnector pull` left it.
   *
   * ⛔ **Only when WordPress is NOT yet installed.** The caller has already asked
   * `wp core is-installed` and returned on success, so this cannot run over a database a
   * developer has been working in. That ordering is the whole safety argument: a re-run of
   * `zinnector dev` must never silently discard local work, and an import is destructive to
   * whatever it lands on.
   *
   * ⛔ **`search-replace` afterwards is not optional.** A WordPress database carries its own
   * absolute site URL in `wp_options` and inside serialised option blobs; imported
   * untouched, the local site redirects every request straight back to the customer's LIVE
   * domain — so a developer would appear to have pulled nothing, would be editing a local
   * copy they never see, and could log in to *production* believing it was localhost.
   * `wp search-replace` is used rather than SQL because it re-serialises PHP arrays
   * correctly; a `sed` over the dump corrupts every serialised string whose length prefix
   * no longer matches.
   *
   * ⛔ **Reported and never fatal.** The containers are up and the files are mounted; a
   * failed import should land the developer on the install wizard with a sentence saying
   * why, not abort a working local site.
   *
   * @returns whether the site now has the customer's own content in it.
   */
  private async importDatabase(dir: string, opts: StartOptions, url: string): Promise<boolean> {
    const dump = join(opts.dir, "database.sql");
    if (!existsSync(dump)) return false;

    const compose = ["compose", "-f", join(dir, "docker-compose.yml"), "-p", projectName(opts.dir)];
    const spin = spinner("importing database.sql");
    // ⛔ Piped on STDIN rather than mounted: `docker compose run` mounts are fixed by the
    // compose file, and the dump lives in the project root, which is NOT one of the mount
    // points (only `wp-content` is). Streaming it in needs no compose change and no
    // temporary copy of a file that holds real people's personal data.
    const imported = await captureStdin(
      "docker",
      [...compose, "run", "--rm", "-T", "wpcli", "wp", "db", "import", "-"],
      createReadStream(dump),
      900_000,
    );
    if (imported.code !== 0) {
      spin.fail("database.sql could not be imported");
      log.dim(
        `  ${(imported.stderr || imported.stdout).trim().split("\n").slice(-2).join(" ").slice(0, 240)}`,
      );
      log.dim("  Starting a blank WordPress instead — your files are still mounted.");
      return false;
    }

    const live = await capture(
      "docker",
      [...compose, "run", "--rm", "wpcli", "wp", "option", "get", "siteurl"],
      120_000,
    );
    const from = live.stdout.trim();
    if (live.code === 0 && from && from !== url) {
      const swapped = await capture(
        "docker",
        [...compose, "run", "--rm", "wpcli", "wp", "search-replace", from, url, "--all-tables"],
        600_000,
      );
      if (swapped.code !== 0) {
        // ⛔ The import SUCCEEDED and the URLs did not move, which is the one outcome that
        // must never be reported as success: every local request would bounce to the live
        // site. Say exactly that, and say what to run.
        spin.fail("the database was imported but its URLs still point at the live site");
        log.dim(`  Run: docker compose run --rm wpcli wp search-replace ${from} ${url}`);
        return true;
      }
    }
    spin.succeed(`imported database.sql  ${pc.dim(`${from || "the site"} → ${url}`)}`);
    log.dim("  Log in with the site's own WordPress accounts — admin/admin was not created.");
    return true;
  }

  /**
   * Write the compose file into `.zinnector/`, not the project root.
   *
   * A generated `docker-compose.yml` at the root collides with the one the
   * developer may already have, and would be swept into the tree `push`
   * deploys. `.zinnector/` is added to `.gitignore` by `zinnector new`.
   */
  private writeCompose(opts: StartOptions): string {
    const dir = join(opts.dir, ".zinnector");
    mkdirSync(dir, { recursive: true });
    const php = opts.php.split(".").slice(0, 2).join(".");
    const image = /^\d+\.\d+/.test(opts.wordpress)
      ? `wordpress:${opts.wordpress}-php${php}-apache`
      : `wordpress:php${php}-apache`;

    // The same mount plan the playground runtime uses, so the two runtimes
    // serve the SAME files. A seam whose implementations disagree about what
    // is being served is worse than having one runtime.
    // ⛔ The WHOLE `host:container` pair is one YAML scalar. Quoting each side
    // separately produces `- "a":"b"`, which compose rejects outright — and a
    // path with a space in it is exactly why the quoting is needed at all.
    const mountLines = mountPlan(opts.dir)
      .map((m) => {
        const target = m.vfs ? `/var/www/html/${m.vfs}` : "/var/www/html";
        return `      - ${JSON.stringify(`${m.host}:${target}`)}`;
      })
      .join("\n");

    const compose = `# Generated by zinnector. Edit freely — it is rewritten on \`zinnector dev\`.
services:
  db:
    image: ${DB_IMAGE}
    environment:
      MARIADB_DATABASE: wordpress
      MARIADB_USER: wordpress
      MARIADB_PASSWORD: wordpress
      MARIADB_ROOT_PASSWORD: wordpress
    volumes:
      - db:/var/lib/mysql
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
      interval: 5s
      timeout: 5s
      retries: 20

  wordpress:
    image: ${image}
    depends_on:
      db:
        condition: service_healthy
    ports:
      - "${opts.port}:80"
    environment:
      WORDPRESS_DB_HOST: db
      WORDPRESS_DB_NAME: wordpress
      WORDPRESS_DB_USER: wordpress
      WORDPRESS_DB_PASSWORD: wordpress
      WORDPRESS_DEBUG: "1"
    volumes:
      - wp:/var/www/html
${mountLines}
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://localhost/"]
      interval: 5s
      timeout: 5s
      retries: 30

  # A one-shot WP-CLI container, held behind a profile so 'up' never starts it.
  # 'zinnector dev' runs it after the web container is healthy, to install
  # WordPress and create the admin user — without this the Docker runtime lands
  # a developer on WordPress's install wizard while the Playground runtime has
  # already signed them in, and a seam whose two sides behave differently is
  # worse than having one runtime.
  wpcli:
    image: wordpress:cli-php${php}
    profiles: ["tools"]
    depends_on:
      db:
        condition: service_healthy
    environment:
      WORDPRESS_DB_HOST: db
      WORDPRESS_DB_NAME: wordpress
      WORDPRESS_DB_USER: wordpress
      WORDPRESS_DB_PASSWORD: wordpress
    volumes:
      - wp:/var/www/html
${mountLines}

volumes:
  db:
  wp:
`;
    writeFileSync(join(dir, "docker-compose.yml"), compose);
    return dir;
  }
}

/** A stable, filesystem-safe compose project name so `down` finds `up`. */
function projectName(dir: string): string {
  const base = dir.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? "zinnector";
  return (
    "zinnector-" +
    base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
  );
}

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

function capture(cmd: string, args: string[], timeoutMs = 30_000): Promise<Captured> {
  return new Promise((resolveResult) => {
    // ⛔ Never `shell: true` — it propagates the caller's shell settings into
    // the child. `docker` is a real executable on every platform we support, so
    // there was never anything to gain here.
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += String(d)));
    child.stderr?.on("data", (d) => (stderr += String(d)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    child.once("error", () => {
      clearTimeout(timer);
      resolveResult({ code: 127, stdout, stderr });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveResult({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * `capture`, but the child reads its stdin from a stream.
 *
 * ⛔ Its own function rather than an option on `capture`, so that the "never write a
 * customer's database to a temporary file" decision has somewhere to live: the dump is
 * real personal data, and copying it into `/tmp` to hand a container a path would leave it
 * there after the command exits, outside the `.gitignore` that protects the original.
 */
function captureStdin(
  cmd: string,
  args: string[],
  input: Readable,
  timeoutMs = 30_000,
): Promise<Captured> {
  return new Promise((resolveResult) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += String(d)));
    child.stderr?.on("data", (d) => (stderr += String(d)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    // ⛔ An EPIPE here is normal, not exceptional: the child may refuse the dump and exit
    // while we are still writing. Unhandled it becomes an uncaught error that takes the
    // whole CLI down, hiding the message the child printed saying WHY it refused.
    input.on("error", () => child.stdin?.destroy());
    child.stdin?.on("error", () => input.destroy());
    input.pipe(child.stdin!);
    child.once("error", () => {
      clearTimeout(timer);
      resolveResult({ code: 127, stdout, stderr });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveResult({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** Stream compose logs for `dev --verbose`. */
export function followComposeLogs(dir: string, dirName: string): void {
  const child = spawn(
    "docker",
    [
      "compose",
      "-f",
      join(dir, "docker-compose.yml"),
      "-p",
      projectName(dirName),
      "logs",
      "-f",
      "--tail",
      "20",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr]) {
    if (stream) createInterface({ input: stream }).on("line", (l) => log.dim(`  ${l}`));
  }
}

export { DOCKER_PHP };
