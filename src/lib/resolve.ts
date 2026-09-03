import type { ZinnApi } from "./api.js";
import { ZinnectorError } from "./errors.js";
import type { Paged, Site } from "./types.js";
import { findProject } from "./project.js";

/**
 * Turn whatever the user typed into a site.
 *
 * People do not remember UUIDs. They remember `example.com`. So a site
 * reference may be an id, a primary domain or a site name, and if none is given
 * we fall back to the linked project in the current directory — which is what
 * makes `zinnector check` work with no arguments at all.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function looksLikeId(ref: string): boolean {
  return UUID.test(ref);
}

/** Every site in scope, following pagination rather than taking page one. */
export async function listAllSites(api: ZinnApi): Promise<Site[]> {
  const out: Site[] = [];
  let page = 1;
  // ⛔ A collection endpoint returns its FIRST page by default (CLAUDE.md
  // §2.54). Taking that as "all sites" is how a lookup reports "no such site"
  // for a site that is simply on page two.
  for (;;) {
    const res = await api.get<Paged<Site> | Site[]>("/v1/sites", {
      page,
      page_size: 100,
    });
    const batch = Array.isArray(res) ? res : (res.results ?? res.items ?? res.data ?? []);
    out.push(...batch);
    if (batch.length < 100) break;
    page += 1;
    if (page > 200) break; // 20,000 sites; a guard, not a limit anybody reaches
  }
  return out;
}

export async function resolveSite(api: ZinnApi, ref?: string): Promise<Site> {
  const reference = ref ?? projectSite();

  if (!reference) {
    throw new ZinnectorError({
      message: "no site given, and this directory is not linked to one",
      detail:
        "Pass a site as an id or a domain, or run this inside a project that `zinnector link` has pointed at a slot.",
      remedy: "zinnector sites",
    });
  }

  if (looksLikeId(reference)) {
    return api.get<Site>(`/v1/sites/${reference}`);
  }

  const all = await listAllSites(api);
  const needle = reference
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  const matches = all.filter(
    (s) =>
      s.primary_domain?.toLowerCase() === needle ||
      s.name?.toLowerCase() === needle ||
      s.id === reference,
  );

  if (matches.length === 1) return matches[0] as Site;

  if (matches.length === 0) {
    const near = all
      .filter(
        (s) =>
          s.primary_domain?.toLowerCase().includes(needle) ||
          s.name?.toLowerCase().includes(needle),
      )
      .slice(0, 5);
    throw new ZinnectorError({
      message: `no site matching “${reference}”`,
      detail:
        all.length === 0
          ? "This organisation has no sites the key can see. That may mean there are none, or that the key lacks `sites.view`."
          : near.length > 0
            ? `Did you mean: ${near.map((s) => s.primary_domain || s.name).join(", ")}?`
            : `${all.length} sites are in scope. Run \`zinnector sites\` to see them.`,
      remedy: "zinnector sites",
    });
  }

  throw new ZinnectorError({
    message: `“${reference}” matches ${matches.length} sites`,
    detail: matches.map((s) => `${s.id}  ${s.primary_domain}`).join("\n"),
    remedy: `zinnector status ${matches[0]?.id}`,
  });
}

/** The site id recorded in the nearest `zinnector.json`, if any. */
export function projectSite(): string | undefined {
  return findProject()?.file.site;
}
