import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";

/**
 * What KIND of WordPress thing is this directory?
 *
 * A developer's working copy is rarely a whole WordPress install — far more
 * often it is one plugin or one theme. Mounting a plugin directory at the web
 * root serves a directory listing and looks like the tool is broken, so both
 * runtimes need to know the difference before they mount anything.
 *
 * Detection reads the files WordPress itself keys off (`style.css` with a
 * `Theme Name:` header, a PHP file with a `Plugin Name:` header), so a
 * directory that WordPress would accept is a directory we accept.
 */

export type ProjectShape = "wordpress" | "wp-content" | "plugin" | "theme" | "files";

export interface Detected {
  shape: ProjectShape;
  /** Where this should be mounted inside the web root. */
  mountPath: string;
  /** Plugin or theme folder name, when that is what it is. */
  slug: string | undefined;
  /** WordPress version found in the working copy, when there is one. */
  wordpressVersion: string | null;
  /** Human sentence for the `dev` banner. */
  description: string;
}

export function detectProject(dir: string): Detected {
  const slug = basename(dir);

  if (existsSync(join(dir, "wp-includes")) || existsSync(join(dir, "wp-load.php"))) {
    return {
      shape: "wordpress",
      mountPath: "/var/www/html",
      slug: undefined,
      wordpressVersion: readWordPressVersion(dir),
      description: "a complete WordPress install",
    };
  }

  if (
    existsSync(join(dir, "themes")) &&
    existsSync(join(dir, "plugins")) &&
    basename(dir) === "wp-content"
  ) {
    return {
      shape: "wp-content",
      mountPath: "/var/www/html/wp-content",
      slug: undefined,
      wordpressVersion: null,
      description: "a wp-content directory",
    };
  }

  if (existsSync(join(dir, "wp-content"))) {
    return {
      shape: "wordpress",
      mountPath: "/var/www/html",
      slug: undefined,
      wordpressVersion: readWordPressVersion(dir),
      description: "a WordPress project",
    };
  }

  const themeHeader = readHeader(join(dir, "style.css"), "Theme Name");
  if (themeHeader) {
    return {
      shape: "theme",
      mountPath: `/var/www/html/wp-content/themes/${slug}`,
      slug,
      wordpressVersion: null,
      description: `the theme “${themeHeader}”`,
    };
  }

  const plugin = findPluginHeader(dir);
  if (plugin) {
    return {
      shape: "plugin",
      mountPath: `/var/www/html/wp-content/plugins/${slug}`,
      slug,
      wordpressVersion: null,
      description: `the plugin “${plugin}”`,
    };
  }

  return {
    shape: "files",
    mountPath: "/var/www/html",
    slug: undefined,
    wordpressVersion: null,
    description: "a directory of files",
  };
}

/** Read `$wp_version` out of `wp-includes/version.php`. */
export function readWordPressVersion(dir: string): string | null {
  for (const rel of ["wp-includes/version.php", "wordpress/wp-includes/version.php"]) {
    try {
      const src = readFileSync(join(dir, rel), "utf8");
      const m = /\$wp_version\s*=\s*['"]([^'"]+)['"]/.exec(src);
      if (m?.[1]) return m[1];
    } catch {
      /* not there */
    }
  }
  return null;
}

/**
 * Pull one header value out of a WordPress file header block.
 *
 * ⛔ The patterns are hardcoded rather than built from the field name. Only two
 * headers are ever read, so a constructed regex bought nothing and cost the
 * guarantee that no caller can ever inject a pattern into it.
 */
const HEADER_RE = {
  "Theme Name": /^[\s*#/]*Theme Name\s*:\s*(.+)$/im,
  "Plugin Name": /^[\s*#/]*Plugin Name\s*:\s*(.+)$/im,
} as const;

type HeaderField = keyof typeof HEADER_RE;

function readHeader(path: string, field: HeaderField): string | null {
  try {
    // WordPress itself reads only the first 8 KB of a file header, so matching
    // that bound means a header we accept is a header WordPress accepts.
    const head = readFileSync(path, "utf8").slice(0, 8192);
    const m = HEADER_RE[field].exec(head);
    return m?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function findPluginHeader(dir: string): string | null {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((f) => f.endsWith(".php"));
  } catch {
    return null;
  }
  // The plugin's main file is conventionally named after its folder, so check
  // that first: on a large plugin this avoids reading dozens of PHP files.
  const preferred = `${basename(dir)}.php`;
  const ordered = entries.includes(preferred)
    ? [preferred, ...entries.filter((f) => f !== preferred)]
    : entries;
  for (const f of ordered.slice(0, 50)) {
    const name = readHeader(join(dir, f), "Plugin Name");
    if (name) return name;
  }
  return null;
}

/** One host directory mapped into the runtime's WordPress tree. */
export interface Mount {
  host: string;
  /** Path inside the WordPress install, e.g. `wp-content/plugins`. */
  vfs: string;
}

/**
 * Work out exactly what to mount, and mount nothing else.
 *
 * ⛔ This function exists because of a defect that made `zinnector dev` look
 * like it worked while serving none of the user's code, and then a second one
 * that served a 500. Both are worth recording, because both are invisible to
 * every check except opening the page:
 *
 *   1. Playground's `--auto-mount` on a project ROOT that merely CONTAINS
 *      `wp-content` mounted nothing at all. The banner said "Ready!", the CLI
 *      said "running", WordPress served 200 — and the developer's plugin was
 *      not there. A success message is not evidence the mount happened.
 *
 *   2. Pointing `--auto-mount` at `wp-content` mounted `themes/` — which a
 *      fresh scaffold leaves EMPTY — straight over the runtime's bundled
 *      themes. WordPress with no theme is a 500, so "mount the user's code"
 *      and "the site still boots" are in direct tension.
 *
 * So mounts are explicit and a directory that has no real content in it is not
 * mounted: an empty `themes/` must not shadow the theme WordPress is relying on.
 */
export function mountPlan(dir: string): Mount[] {
  const detected = detectProject(dir);

  if (detected.shape === "plugin") {
    return [{ host: dir, vfs: `wp-content/plugins/${detected.slug}` }];
  }
  if (detected.shape === "theme") {
    return [{ host: dir, vfs: `wp-content/themes/${detected.slug}` }];
  }
  if (detected.shape === "wordpress" && existsSync(join(dir, "wp-includes"))) {
    // A complete install: the whole tree is theirs, core included.
    return [{ host: dir, vfs: "" }];
  }

  const contentRoot = detected.shape === "wp-content" ? dir : join(dir, "wp-content");
  if (!existsSync(contentRoot)) {
    return [{ host: dir, vfs: "" }];
  }

  const mounts: Mount[] = [];
  for (const name of ["plugins", "themes", "mu-plugins", "uploads", "languages"]) {
    const sub = join(contentRoot, name);
    if (hasRealContent(sub)) {
      mounts.push({ host: sub, vfs: `wp-content/${name}` });
    }
  }
  return mounts;
}

/**
 * True when a directory holds something other than placeholders.
 *
 * `.gitkeep` is the specific case: it exists to make git track an empty
 * directory, and treating it as content is what mounted an empty `themes/`
 * over the runtime's own and produced a 500.
 */
export function hasRealContent(dir: string): boolean {
  try {
    return readdirSync(dir).some(
      (f) => f !== ".gitkeep" && f !== ".gitignore" && f !== ".DS_Store",
    );
  } catch {
    return false;
  }
}
