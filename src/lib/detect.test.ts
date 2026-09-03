import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProject, mountPlan, hasRealContent, readWordPressVersion } from "./detect.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zinnector-detect-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const put = (rel: string, contents = "") => {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, contents);
};

describe("detectProject", () => {
  it("recognises a complete WordPress install", () => {
    put("wp-includes/version.php", "<?php $wp_version = '6.8.1';");
    put("wp-load.php");
    const d = detectProject(dir);
    expect(d.shape).toBe("wordpress");
    expect(d.wordpressVersion).toBe("6.8.1");
  });

  it("recognises a project that merely contains wp-content", () => {
    put("wp-content/plugins/.gitkeep");
    expect(detectProject(dir).shape).toBe("wordpress");
  });

  it("recognises a plugin by its header, not by its filename", () => {
    put("anything.php", "<?php\n/**\n * Plugin Name: My Plugin\n */\n");
    const d = detectProject(dir);
    expect(d.shape).toBe("plugin");
    expect(d.description).toContain("My Plugin");
  });

  it("recognises a theme by its style.css header", () => {
    put("style.css", "/*\nTheme Name: My Theme\n*/\n");
    const d = detectProject(dir);
    expect(d.shape).toBe("theme");
    expect(d.description).toContain("My Theme");
  });

  it("falls back to plain files when nothing identifies it", () => {
    put("index.html", "<h1>hi</h1>");
    expect(detectProject(dir).shape).toBe("files");
  });

  it("does not mistake a PHP file with no plugin header for a plugin", () => {
    put("helpers.php", "<?php function x() {}\n");
    expect(detectProject(dir).shape).toBe("files");
  });
});

describe("readWordPressVersion", () => {
  it("returns null when there is no install", () => {
    expect(readWordPressVersion(dir)).toBeNull();
  });

  it("reads the version out of version.php", () => {
    put("wp-includes/version.php", "<?php\n$wp_version = '6.7.2';\n");
    expect(readWordPressVersion(dir)).toBe("6.7.2");
  });
});

describe("hasRealContent", () => {
  it("is false for a directory that does not exist", () => {
    expect(hasRealContent(join(dir, "nope"))).toBe(false);
  });

  it("is false for a directory holding only a .gitkeep", () => {
    put("themes/.gitkeep");
    expect(hasRealContent(join(dir, "themes"))).toBe(false);
  });

  it("is true once something real is in it", () => {
    put("themes/.gitkeep");
    put("themes/mytheme/style.css", "/*\nTheme Name: T\n*/");
    expect(hasRealContent(join(dir, "themes"))).toBe(true);
  });
});

/**
 * ⛔ REGRESSION TESTS. Both of these describe defects that shipped in this
 * command and were found only by opening the page — every gate was green and
 * the CLI printed "running" in both cases.
 */
describe("mountPlan", () => {
  it("mounts the wp-content subdirectories of a project root", () => {
    // Defect 1: the runtime's own `--auto-mount` on a project root that merely
    // CONTAINS wp-content mounted NOTHING, while still reporting success.
    put("wp-content/plugins/hello/hello.php", "<?php\n/**\n * Plugin Name: Hello\n */");
    put("wp-content/mu-plugins/dev.php", "<?php");
    const mounts = mountPlan(dir);
    const vfs = mounts.map((m) => m.vfs).sort();
    expect(vfs).toEqual(["wp-content/mu-plugins", "wp-content/plugins"]);
    expect(mounts.every((m) => m.host.startsWith(dir))).toBe(true);
  });

  it("does NOT mount an empty themes directory over the runtime's own themes", () => {
    // Defect 2: mounting a scaffold's empty `themes/` shadowed the bundled
    // theme and WordPress answered 500. A .gitkeep is not content.
    put("wp-content/plugins/hello/hello.php", "<?php");
    put("wp-content/themes/.gitkeep");
    const vfs = mountPlan(dir).map((m) => m.vfs);
    expect(vfs).toContain("wp-content/plugins");
    expect(vfs).not.toContain("wp-content/themes");
  });

  it("mounts themes once there is a real theme in it", () => {
    put("wp-content/themes/mine/style.css", "/*\nTheme Name: Mine\n*/");
    expect(mountPlan(dir).map((m) => m.vfs)).toContain("wp-content/themes");
  });

  it("mounts a plugin project into wp-content/plugins/<slug>", () => {
    put("my-plugin.php", "<?php\n/**\n * Plugin Name: P\n */");
    const mounts = mountPlan(dir);
    expect(mounts).toHaveLength(1);
    expect(mounts[0]?.vfs).toMatch(/^wp-content\/plugins\//);
    expect(mounts[0]?.host).toBe(dir);
  });

  it("mounts a theme project into wp-content/themes/<slug>", () => {
    put("style.css", "/*\nTheme Name: T\n*/");
    const mounts = mountPlan(dir);
    expect(mounts).toHaveLength(1);
    expect(mounts[0]?.vfs).toMatch(/^wp-content\/themes\//);
  });

  it("mounts a complete WordPress install at the root", () => {
    put("wp-includes/version.php", "<?php $wp_version = '6.8';");
    const mounts = mountPlan(dir);
    expect(mounts).toEqual([{ host: dir, vfs: "" }]);
  });

  it("never returns a mount whose vfs escapes wp-content", () => {
    put("wp-content/plugins/a/a.php", "<?php");
    for (const m of mountPlan(dir)) {
      expect(m.vfs).not.toContain("..");
    }
  });
});
