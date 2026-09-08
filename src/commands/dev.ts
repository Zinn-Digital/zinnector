import type { Command } from "commander";
import { PlaygroundRuntime } from "../runtime/playground.js";
import { DockerRuntime } from "../runtime/docker.js";
import { isRuntimeName, type Runtime, type RuntimeName } from "../runtime/index.js";
import { ZinnectorError } from "../lib/errors.js";
import { findProject } from "../lib/project.js";
import { detectProject } from "../lib/detect.js";
import { heading, log, pc } from "../lib/ui.js";

/**
 * `zinnector dev` — the local playground.
 *
 * The whole promise is that this works on a laptop with nothing installed but
 * Node. That is why the default runtime is WASM and why the Docker one has to
 * be asked for by name rather than being fallen back to silently: a developer
 * who thinks they are testing on WASM and is actually on Docker (or the other
 * way round) has been given the wrong answer by a tool that was trying to help.
 */

export function pickRuntime(name: RuntimeName): Runtime {
  return name === "docker" ? new DockerRuntime() : new PlaygroundRuntime();
}

export function registerDev(program: Command): void {
  program
    .command("dev")
    .description("run this project locally — no Docker required")
    .option("--php <version>", "PHP version to run (5.2–8.5 on playground, 7.4–8.5 on docker)")
    .option("--wp <version>", "WordPress version")
    .option("-p, --port <port>", "port to serve on")
    .option("--runtime <name>", "playground (default) or docker")
    .option("--login", "log in as admin automatically", true)
    .option("--no-login", "do not log in automatically")
    .option("--once", "boot, report what is running, then stop")
    .option("--yes", "install the local runtime without asking")
    .option("--reset-runtime", "delete the installed runtime and install it again")
    .option("-v, --verbose", "show the runtime's own output")
    .action(
      async (opts: {
        php?: string;
        wp?: string;
        port?: string;
        runtime?: string;
        login: boolean;
        once?: boolean;
        yes?: boolean;
        resetRuntime?: boolean;
        verbose?: boolean;
      }) => {
        const project = findProject();
        const dir = project?.dir ?? process.cwd();
        const file = project?.file;

        const runtimeName = opts.runtime ?? file?.runtime ?? "playground";
        if (!isRuntimeName(runtimeName)) {
          throw new ZinnectorError({
            message: `unknown runtime “${runtimeName}”`,
            detail: "Runtimes: playground (WASM, no Docker) or docker (native PHP + MariaDB).",
            remedy: "zinnector dev --runtime playground",
          });
        }

        const php = opts.php ?? file?.php ?? "8.3";
        const wordpress = opts.wp ?? file?.wordpress ?? "latest";
        const port = Number(opts.port ?? file?.port ?? 9400);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new ZinnectorError({
            message: `“${opts.port}” is not a port`,
            remedy: "zinnector dev --port 9400",
          });
        }

        const runtime = pickRuntime(runtimeName);
        const detected = detectProject(dir);

        const availability = await runtime.available();
        if (!availability.ok && !availability.installable) {
          throw new ZinnectorError({
            message: availability.reason ?? `the ${runtimeName} runtime is not available`,
            detail:
              runtimeName === "docker"
                ? "The playground runtime needs no daemon and no images — it is the default for this reason."
                : undefined,
            remedy: availability.remedy ?? "zinnector dev --runtime playground",
          });
        }
        await runtime.ensure({ yes: Boolean(opts.yes), reset: Boolean(opts.resetRuntime) });

        heading(project?.file.name ?? detected.description, runtime.label);
        log.plain("");
        log.plain(`  ${pc.dim("serving")}    ${detected.description}`);
        log.plain(`  ${pc.dim("from")}       ${dir}`);
        log.plain(`  ${pc.dim("php")}        ${php}`);
        log.plain(`  ${pc.dim("wordpress")}  ${wordpress}`);
        log.plain("");

        if (opts.once) {
          const probe = await runtime.probe({ dir, port, php, wordpress });
          log.ok("runtime reported:");
          log.plain(`  ${pc.dim("php")}         ${probe.php ?? pc.dim("not reported")}`);
          log.plain(`  ${pc.dim("wordpress")}   ${probe.wordpress ?? pc.dim("not reported")}`);
          log.plain(
            `  ${pc.dim("extensions")}  ${
              probe.extensionsKnown ? probe.extensions.join(", ") : pc.dim("not enumerable")
            }`,
          );
          log.plain("");
          return;
        }

        const handle = await runtime.start({
          dir,
          port,
          php,
          wordpress,
          login: opts.login,
          verbose: Boolean(opts.verbose),
        });

        log.ok(`running at ${pc.bold(pc.cyan(handle.url))}`);
        log.dim(`  admin: ${handle.loginHint}`);
        log.plain("");
        log.dim("  Ctrl-C to stop");
        log.plain("");

        let stopping = false;
        const stop = async () => {
          if (stopping) return;
          stopping = true;
          log.plain("");
          log.step("stopping…");
          await handle.stop();
          log.ok("stopped");
          process.exit(0);
        };
        process.on("SIGINT", () => void stop());
        process.on("SIGTERM", () => void stop());

        await handle.wait();
      },
    );
}
