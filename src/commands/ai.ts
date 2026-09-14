import type { Command } from "commander";
import { ZinnApi } from "../lib/api.js";
import { listAll, resolveSite } from "../lib/resolve.js";
import { ZinnectorError } from "../lib/errors.js";
import { findProject } from "../lib/project.js";
import { detectProject } from "../lib/detect.js";
import { readdirSync } from "node:fs";
import { data, heading, log, pc, spinner, wrap } from "../lib/ui.js";
import type { AssistantConversation, PrincipalResponse } from "../lib/types.js";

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
    .command("ai")
    .argument("<question...>", "what you want to ask, in plain words — quoting it is optional")
    .description("ask the Zinn Digital assistant, with this project as context")
    .option("-s, --site <site>", "ask about a particular site")
    .option("--org <id>", "the organisation to ask as, when your account belongs to more than one")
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
    .action(
      async (
        parts: string[],
        opts: { site?: string; org?: string; context: boolean; json?: boolean },
      ) => {
        const api = ZinnApi.fromEnv(program.opts()["profile"]);
        const question = parts.join(" ").trim();

        let siteId: string | undefined;
        let orgId = opts.org;
        if (opts.site) {
          const site = await resolveSite(api, opts.site);
          siteId = site.id;
          orgId ??= site.org_id;
        } else if (opts.context) {
          const project = findProject();
          if (project?.file.site) {
            siteId = project.file.site;
            orgId ??= (await resolveSite(api, siteId)).org_id;
          }
        }

        const pageContext = opts.context ? describeProject() : undefined;

        // ⛔ W43-81 (D25914): this created the conversation with `{}`. The engine requires
        // `org_id` from anybody who can act in more than one organisation — an agency owner, a
        // reseller, anyone invited to a second org — so for them `zinnector ai` failed on its first
        // request, every time, with "org_id is required". The site's own org answers it; with no
        // site we ask rather than pick one of their organisations for them (§2.44).
        if (!orgId) orgId = await soleOrganisation(api);
        const conversation = await api.post<AssistantConversation>(
          "/v1/assistant/conversations",
          orgId ? { org_id: orgId } : {},
        );

        const spin = spinner("thinking");
        // ⛔ W43-81 (D25914): the project description went in `page_context`, which the engine
        // accepts only as a ROUTE PATH (`^/[A-Za-z0-9/_.:@%-]*$`, at most 120 characters) — so
        // every `zinnector ai` asked from a directory was refused with 422 before the model ran.
        // The route hint is the CLI's own; the working-copy shape rides in the question, bounded
        // so a large directory can never push the question itself past the engine's 4,000.
        const body: Record<string, unknown> = {
          question: withContext(question, pageContext),
          page_context: CLI_ROUTE,
        };
        if (siteId) body["site_id"] = siteId;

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
      },
    );
}

/**
 * The one organisation this credential can act in, or `undefined` when the engine can decide
 * alone. With several, refuse and list them — choosing the first would put the question, and
 * its spend, on an organisation the person never named.
 */
async function soleOrganisation(api: ZinnApi): Promise<string | undefined> {
  if (!api.isPerson) return undefined; // a key belongs to exactly one organisation
  const me = await api.get<PrincipalResponse>("/v1/me");
  const orgIds = [...new Set((me.memberships ?? []).map((m) => m.org_id))];
  if (orgIds.length <= 1) return orgIds[0];
  const orgs = await listAll<{ id: string; name?: string }>(api, "/v1/orgs");
  const named = new Map(orgs.map((o) => [o.id, o.name ?? ""]));
  throw new ZinnectorError({
    message: `your account belongs to ${orgIds.length} organisations — say which one to ask as`,
    detail: orgIds.map((id) => `${id}  ${named.get(id) ?? ""}`.trimEnd()).join("\n"),
    remedy: `zinnector ai --org ${orgIds[0]} "…"   (or --site <site>, which implies its organisation)`,
  });
}

/** What the assistant is told about where the question came from: the terminal, not a screen. */
export const CLI_ROUTE = "/zinnector";
/** `AssistantAsk.question` maxLength in the spec. */
export const QUESTION_MAX = 4000;

/** The question, followed by the project's shape — the question always survives whole. */
export function withContext(question: string, context: string | undefined): string {
  if (!context) return question;
  const room = QUESTION_MAX - question.length - 2;
  if (room < 40) return question.slice(0, QUESTION_MAX);
  return `${question}\n\n${context.slice(0, room)}`;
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
