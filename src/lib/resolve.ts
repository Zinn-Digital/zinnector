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

/** The page size every collection read asks for — the spec's `Limit` maximum. */
export const PAGE_LIMIT = 200;

/**
 * Every row of a cursor-paginated collection, following `page.next_cursor` to the end.
 *
 * ⛔⛔ W43-81 (D25910): this used to send `page` / `page_size` and stop when a batch came back
 * shorter than 100. The engine reads NEITHER — its collections take `cursor` and `limit`
 * (default 50) — so every read returned the first 50 rows, `50 < 100` ended the loop, and an
 * account with 51 sites was told site #51 did not exist. The comment above the old loop said it
 * "followed pagination", which is exactly why nobody looked (§2.24). The stop condition is now
 * the server's own `has_more`, never a length comparison against a size the server may clamp.
 */
export async function listAll<T>(
  api: ZinnApi,
  path: string,
  query: Record<string, string | number | boolean | undefined> = {},
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let pages = 0; ; pages++) {
    const res = await api.get<Paged<T> | T[]>(path, { ...query, limit: PAGE_LIMIT, cursor });
    if (Array.isArray(res)) return res; // an unpaginated list is already complete
    out.push(...(res.data ?? res.results ?? res.items ?? []));
    const next = res.page?.has_more ? res.page.next_cursor : null;
    if (!next || next === cursor) break;
    cursor = next;
    // 20,000 pages of 200: a guard against a server that repeats a cursor, not a limit anybody reaches.
    if (pages > 20_000) break;
  }
  return out;
}

/** Every site in scope, across every page. */
export function listAllSites(api: ZinnApi): Promise<Site[]> {
  return listAll<Site>(api, "/v1/sites");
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
