import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { resolveSite } from "../lib/resolve.js";
import { findProject } from "../lib/project.js";
import { detectProject } from "../lib/detect.js";
import { readdirSync } from "node:fs";
import { data, heading, log, pc, spinner, wrap } from "../lib/ui.js";
import type { AssistantConversation } from "../lib/types.js";

/**
 * `zinnector ai` — the assistant, in the terminal.
 *
 * ⛔ It runs on the PLATFORM, not on a key of yours pasted into a config file.
 * That matters for three reasons: the answers are grounded in your actual
 * account (it can see the site you are asking about), the spend lands on the
 * one meter the platform already bills, and no model credential ever touches
 * this machine. The CLI sends a question and renders an answer; it holds no
 * prompt, no model name and no key.
 *
 * Context is sent, never guessed: when you ask from inside a project the site
 * id and the shape of the working copy go with the question, because "why is my
 * plugin not loading" is a different question depending on which plugin.
 */

interface AssistantMessage {
  id?: string;
  role?: string;
  text?: string;
  cited_slugs?: string[];
  needs_human?: boolean;
  created_at?: string;
}

export function registerAi(program: Command): void {
  program
    .command("ai <question...>")
    .description("ask the Zinn Digital assistant, with this project as context")
    .option("-s, --site <site>", "ask about a particular site")
    .option("--no-context", "do not send anything about the local project")
    .option("--json", "machine-readable output")
    .addHelpText(
      "after",
      `
  ${pc.dim("$")} zinnector ai "why is my deploy failing?"
  ${pc.dim("$")} zinnector ai "how do I move this site to php 8.3" --site example.com

Runs on the platform against your account, so it can see your sites. No model
key is stored on this machine and nothing you ask leaves your organisation.
`,
    )
    .action(async (parts: string[], opts: { site?: string; context: boolean; json?: boolean }) => {
      const api = ZinnApi.fromEnv(program.opts()["profile"]);
      const question = parts.join(" ").trim();

      let siteId: string | undefined;
      if (opts.site) {
        siteId = (await resolveSite(api, opts.site)).id;
      } else if (opts.context) {
        const project = findProject();
        if (project?.file.site) siteId = project.file.site;
      }

      const pageContext = opts.context ? describeProject() : undefined;

      const conversation = await api.post<AssistantConversation>("/v1/assistant/conversations", {});

      const spin = spinner("thinking");
      const body: Record<string, unknown> = { question };
      if (siteId) body["site_id"] = siteId;
      if (pageContext) body["page_context"] = pageContext;

      const reply = await api.post<AssistantMessage>(
        `/v1/assistant/conversations/${conversation.id}/messages`,
        body,
        // Model calls are slower than database reads, and a 30s default would
        // time out a good answer.
        { timeoutMs: 120_000 },
      );
      spin.stop();

      if (opts.json) {
        return data(JSON.stringify({ conversation: conversation.id, reply }, null, 2));
      }

      const text = reply.text ?? "";
      heading("Zinn Digital assistant");
      log.plain("");
      if (!text.trim()) {
        // §2.44 — an empty answer is not a good answer, and must not be
        // rendered as one.
        log.warn("the assistant returned an empty answer");
        log.dim(`  conversation ${conversation.id}`);
        log.plain("");
        process.exitCode = 1;
        return;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) {
          log.plain("");
          continue;
        }
        for (const wrapped of wrap(line, 76)) log.plain(`  ${wrapped}`);
      }
      log.plain("");
      if (reply.cited_slugs && reply.cited_slugs.length > 0) {
        log.dim("  sources:");
        for (const slug of reply.cited_slugs) {
          log.plain(`    ${pc.dim("·")} ${pc.cyan(`https://zinndigital.com/kb/${slug}`)}`);
        }
        log.plain("");
      }
      if (reply.needs_human) {
        log.info("this looks like one for a person — the assistant flagged it");
        log.dim(`  ${pc.cyan("zinnector ai --help")} · or open a ticket in the dashboard`);
        log.plain("");
      }
    });
}

/**
 * A short, factual description of the working copy.
 *
 * ⛔ Deliberately shape-only: names of directories and what kind of project this
 * is. No file contents, no environment, no credentials. A context blob that
 * quietly uploaded source would be a surprise nobody consented to.
 */
function describeProject(): string | undefined {
  const project = findProject();
  const dir = project?.dir ?? process.cwd();
  const detected = detectProject(dir);
  let entries: string[] = [];
  try {
    entries = readdirSync(dir)
      .filter((f) => !f.startsWith("."))
      .slice(0, 25);
  } catch {
    /* unreadable directory is not worth failing over */
  }
  const bits = [
    `local project: ${detected.description}`,
    project?.file.php ? `php ${project.file.php}` : null,
    project?.file.wordpress ? `wordpress ${project.file.wordpress}` : null,
    project?.file.runtime ? `runtime ${project.file.runtime}` : null,
    entries.length > 0 ? `top level: ${entries.join(", ")}` : null,
  ].filter(Boolean);
  return bits.length > 0 ? `zinnector CLI — ${bits.join("; ")}` : undefined;
}
