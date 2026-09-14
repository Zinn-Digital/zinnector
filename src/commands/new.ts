import type { Command } from "commander";
import { existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { ZinnectorError } from "../lib/errors.js";
import { writeProject, type ProjectFile } from "../lib/project.js";
import { heading, log, pc } from "../lib/ui.js";

/**
 * `zinnector new` — scaffold something you can actually run in the next breath.
 *
 * ⛔ Nothing here is a placeholder (CLAUDE.md §2.41). Every template produces
 * files that boot: the plugin activates, the theme can be selected, the site
 * serves. A scaffold with a TODO in it is a "coming soon" page for developers.
 */

const TEMPLATES = ["site", "plugin", "theme"] as const;
type Template = (typeof TEMPLATES)[number];

const DEFAULT_PHP = "8.3";

export function registerNew(program: Command): void {
  program
    .command("new")
    .argument(
      "[name]",
      "directory to create the project in, and the project's name — required unless --here",
    )
    .description("scaffold a WordPress project you can run immediately")
    .option("-t, --template <kind>", `one of: ${TEMPLATES.join(", ")}`, "site")
    .option("--php <version>", "PHP version to develop against", DEFAULT_PHP)
    .option("--wp <version>", "WordPress version for the local runtime", "latest")
    .option("--runtime <name>", "playground or docker", "playground")
    .option("--here", "scaffold into the current directory instead of a new one")
    .action(
      async (
        name: string | undefined,
        opts: {
          template: string;
          php: string;
          wp: string;
          runtime: string;
          here?: boolean;
        },
      ) => {
        if (!TEMPLATES.includes(opts.template as Template)) {
          throw new ZinnectorError({
            message: `unknown template “${opts.template}”`,
            detail: `Templates: ${TEMPLATES.join(", ")}.`,
            remedy: "zinnector new my-site --template site",
          });
        }
        const template = opts.template as Template;

        const dir = opts.here ? process.cwd() : resolve(process.cwd(), name ?? "");
        if (!opts.here && !name) {
          throw new ZinnectorError({
            message: "a name is needed",
            detail: "Give the project a directory name, or pass --here to scaffold in place.",
            remedy: "zinnector new my-site",
          });
        }

        const projectName = basename(dir);
        const slug = slugify(projectName);

        if (existsSync(dir)) {
          const entries = readdirSync(dir).filter((f) => f !== ".git");
          if (entries.length > 0 && !opts.here) {
            throw new ZinnectorError({
              message: `${dir} already exists and is not empty`,
              detail: "Nothing was written. Pick another name, or use --here deliberately.",
              remedy: `zinnector new ${slug}-2`,
            });
          }
        }
        mkdirSync(dir, { recursive: true });

        const written: string[] = [];
        const put = (rel: string, contents: string) => {
          const full = join(dir, rel);
          mkdirSync(join(full, ".."), { recursive: true });
          if (existsSync(full)) {
            log.warn(`kept your existing ${rel}`);
            return;
          }
          writeFileSync(full, contents);
          written.push(rel);
        };

        if (template === "plugin") scaffoldPlugin(put, projectName, slug);
        else if (template === "theme") scaffoldTheme(put, projectName, slug);
        else scaffoldSite(put, projectName);

        put(".gitignore", GITIGNORE);

        const project: ProjectFile = {
          $schema: "https://zinndigital.com/schema/zinnector.json",
          name: projectName,
          php: opts.php,
          wordpress: opts.wp,
          runtime: opts.runtime === "docker" ? "docker" : "playground",
          port: 9400,
        };
        writeProject(dir, project);
        written.push("zinnector.json");

        heading(`Created ${projectName}`, template);
        log.plain("");
        for (const f of written.sort()) log.plain(`  ${pc.green("+")} ${f}`);
        log.plain("");
        log.plain(`  ${pc.dim("php")}        ${opts.php}`);
        log.plain(`  ${pc.dim("wordpress")}  ${opts.wp}`);
        log.plain(`  ${pc.dim("runtime")}    ${project.runtime}`);
        log.plain("");
        log.step("run it:");
        if (!opts.here) log.plain(`    ${pc.cyan(`cd ${name}`)}`);
        log.plain(`    ${pc.cyan("zinnector dev")}`);
        log.plain("");
        log.step("then, when you have a hosting slot:");
        log.plain(`    ${pc.cyan("zinnector link")}     ${pc.dim("# point it at a site")}`);
        log.plain(`    ${pc.cyan("zinnector check")}    ${pc.dim("# pre-flight before you push")}`);
        log.plain(`    ${pc.cyan("zinnector push")}`);
        log.plain("");
      },
    );
}

type Put = (rel: string, contents: string) => void;

function scaffoldSite(put: Put, name: string): void {
  // A `wp-content` shaped project: this is what both runtimes mount, and it is
  // what a real WordPress project usually IS in source control — core is not
  // committed, your plugins and themes are.
  put("wp-content/plugins/.gitkeep", "");
  put("wp-content/themes/.gitkeep", "");
  put(
    "wp-content/mu-plugins/000-zinnector-dev.php",
    `<?php
/**
 * Plugin Name: ${name} — development helpers
 * Description: Loaded only by the local Zinnector playground. Safe to delete.
 *
 * A must-use plugin runs before everything else and cannot be deactivated by
 * accident, which makes it the right place for settings you want while you are
 * developing and never in production.
 */

if (!defined('ABSPATH')) {
    exit;
}

// Surface notices instead of swallowing them: a warning you cannot see is a
// warning you ship.
if (!defined('WP_DEBUG_DISPLAY')) {
    define('WP_DEBUG_DISPLAY', true);
}

add_action('init', static function (): void {
    if (!defined('ZINNECTOR_DEV')) {
        define('ZINNECTOR_DEV', true);
    }
});
`,
  );
  put(
    "README.md",
    `# ${name}

A WordPress project managed with [Zinnector](https://zinndigital.com/zinnector).

    zinnector dev      # run it locally — no Docker required
    zinnector check    # compare this against the slot before deploying
    zinnector push     # deploy

\`wp-content/\` is the part of WordPress that is yours. Core is supplied by the
runtime locally and by the platform in production, so it is not committed here.
`,
  );
}

function scaffoldPlugin(put: Put, name: string, slug: string): void {
  const prefix = slug.replace(/-/g, "_");
  put(
    `${slug}.php`,
    `<?php
/**
 * Plugin Name:       ${name}
 * Description:       A WordPress plugin scaffolded by Zinnector.
 * Version:           0.1.0
 * Requires at least: 6.5
 * Requires PHP:      8.1
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       ${slug}
 * Domain Path:       /languages
 */

declare(strict_types=1);

if (!defined('ABSPATH')) {
    exit;
}

define('${prefix.toUpperCase()}_VERSION', '0.1.0');
define('${prefix.toUpperCase()}_FILE', __FILE__);

/**
 * Load translations.
 *
 * Every user-facing string in this plugin goes through __() with the
 * '${slug}' text domain, so the plugin can be translated without being edited.
 */
add_action('init', static function (): void {
    load_plugin_textdomain('${slug}', false, dirname(plugin_basename(__FILE__)) . '/languages');
});

/**
 * A visible sign of life, so a fresh install proves it is loaded.
 */
add_action('admin_notices', static function (): void {
    if (!current_user_can('manage_options')) {
        return;
    }
    printf(
        '<div class="notice notice-info is-dismissible"><p>%s</p></div>',
        esc_html__('${name} is active.', '${slug}')
    );
});
`,
  );
  put(
    "readme.txt",
    `=== ${name} ===
Contributors:
Tags:
Requires at least: 6.5
Tested up to: 6.8
Requires PHP: 8.1
Stable tag: 0.1.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

A WordPress plugin scaffolded by Zinnector.

== Description ==

Describe the plugin here.

== Changelog ==

= 0.1.0 =
* Initial scaffold.
`,
  );
  put(
    "README.md",
    `# ${name}

    zinnector dev      # runs WordPress with this plugin already active
    zinnector check    # pre-flight against your hosting slot
    zinnector push
`,
  );
}

function scaffoldTheme(put: Put, name: string, slug: string): void {
  put(
    "style.css",
    `/*
Theme Name: ${name}
Theme URI: https://zinndigital.com/
Description: A block theme scaffolded by Zinnector.
Version: 0.1.0
Requires at least: 6.5
Tested up to: 6.8
Requires PHP: 8.1
License: GNU General Public License v2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html
Text Domain: ${slug}
*/
`,
  );
  // A block theme needs theme.json plus templates/index.html to be selectable.
  // Anything less scaffolds a theme WordPress refuses to activate.
  put(
    "theme.json",
    JSON.stringify(
      {
        $schema: "https://schemas.wp.org/trunk/theme.json",
        version: 3,
        settings: {
          appearanceTools: true,
          layout: { contentSize: "45rem", wideSize: "60rem" },
          color: {
            palette: [
              { slug: "base", color: "#ffffff", name: "Base" },
              { slug: "contrast", color: "#111111", name: "Contrast" },
            ],
          },
        },
        styles: {
          color: {
            background: "var(--wp--preset--color--base)",
            text: "var(--wp--preset--color--contrast)",
          },
          typography: {
            fontFamily: "system-ui, sans-serif",
            fontSize: "1.05rem",
            lineHeight: "1.6",
          },
        },
      },
      null,
      2,
    ) + "\n",
  );
  put(
    "templates/index.html",
    `<!-- wp:template-part {"slug":"header","tagName":"header"} /-->

<!-- wp:group {"tagName":"main","layout":{"type":"constrained"}} -->
<main class="wp-block-group">
  <!-- wp:query {"query":{"perPage":10,"postType":"post"}} -->
  <div class="wp-block-query">
    <!-- wp:post-template -->
      <!-- wp:post-title {"isLink":true} /-->
      <!-- wp:post-excerpt /-->
    <!-- /wp:post-template -->
  </div>
  <!-- /wp:query -->
</main>
<!-- /wp:group -->

<!-- wp:template-part {"slug":"footer","tagName":"footer"} /-->
`,
  );
  put(
    "parts/header.html",
    `<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group"><!-- wp:site-title /--></div>
<!-- /wp:group -->
`,
  );
  put(
    "parts/footer.html",
    `<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group"><!-- wp:paragraph --><p>Powered by WordPress.</p><!-- /wp:paragraph --></div>
<!-- /wp:group -->
`,
  );
  put(
    "functions.php",
    `<?php

declare(strict_types=1);

if (!defined('ABSPATH')) {
    exit;
}

add_action('after_setup_theme', static function (): void {
    add_theme_support('wp-block-styles');
    add_theme_support('responsive-embeds');
    load_theme_textdomain('${slug}', get_template_directory() . '/languages');
});
`,
  );
}

const GITIGNORE = `# Zinnector
.zinnector/
.playground/

# WordPress core and uploads are not yours to commit
wp-content/uploads/
wp-content/upgrade/
wp-content/cache/

node_modules/
vendor/
.DS_Store
*.log
.env
`;

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "zinnector-project"
  );
}
