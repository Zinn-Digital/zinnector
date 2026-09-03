# Zinnector

**The Zinn Digital developer CLI.** Build a WordPress site locally with nothing installed but
Node, check it against the hosting slot you are about to deploy to, and push.

```bash
npm install -g zinnector
```

Free and MIT-licensed. `zinnector new` and `zinnector dev` need no account at all.

---

## The short version

```bash
zinnector new my-site      # scaffold a project that boots immediately
cd my-site
zinnector dev              # a real WordPress, locally, with no Docker

zinnector login            # when you have hosting
zinnector link             # point the project at a slot
zinnector check            # pre-flight: what will not match?
zinnector push             # deploy
```

## Why the middle one matters

You built on PHP 8.3. The slot runs 7.4. Nothing tells you until the site is white.

```
$ zinnector check

Pre-flight — example.com  ·  01a03f39-730a-7dc4-84b0-5d4f7582dd04
──────────────────────────────────────────────────────────────────

  local   php 8.3   1,284 files, 12.4 MB
  slot    php 7.4.33   target fleet
  local php is the version DECLARED in zinnector.json — run with --probe to measure it

  ✖ high      php 8.3 locally, 7.4 on the slot
      You built against PHP 8.3, which is newer than the PHP 7.4 the
      slot runs. Code that uses syntax or functions added after the
      slot's version will fatal at runtime, not at deploy time.
      try zinnector php 8.3

  ⚠ warn      the slot runs php 7.4, which is past end of life
      An end-of-life PHP receives no security fixes. The platform keeps
      grandfathered versions running rather than forcing a migration,
      but new sites cannot select one.
      try zinnector php --list

  ⚠ warn      the slot cannot switch to php 8.3
      Your local version is not offered for this site's product line.
      The slot offers: 7.4, 8.0, 8.1.
      try zinnector dev --php 7.4

  ? unknown   local php extensions could not be enumerated
      try zinnector dev --once

  5 passed  ·  3 to look at  ·  2 could not be checked

  none of this blocks a deploy — zinnector push --force proceeds anyway
```

**It warns; it never blocks.** Every finding is overridable. You know things about your own
site that a checker does not, and a tool that refuses to deploy is a tool people uninstall.

**"Could not check" is its own outcome.** A check that cannot see its subject reports
`unknown`, never `pass`. That is why the summary says _"2 could not be checked"_ instead of
telling you everything is fine.

### What it compares

| check           | against                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| PHP version     | major gaps graded high, minor gaps lower — grading everything critical teaches people to skip the warning |
| PHP switchable  | whether the slot can even move to the version you built on                                                |
| PHP end of life | whether the slot runs something unsupported                                                               |
| PHP applied     | whether the machine has confirmed the version, or merely been told                                        |
| disk            | your project's size against the headroom actually left, not against the plan                              |
| file count      | separately — a WordPress tree can exhaust its inode allowance while well under its disk cap               |
| WordPress       | your working copy against the live install, and which way round                                           |
| provisioning    | whether the slot has finished being built                                                                 |
| deploy path     | whether a git repository is connected to push to                                                          |

---

## Two local runtimes, both real

**`playground` (default)** — WordPress Playground: PHP compiled to WebAssembly, running inside
Node. No Docker, no MAMP, no PHP on your PATH. Any PHP from **5.2 to 8.5**.

**`docker`** — `php-fpm` and MariaDB containers. Slower, needs a daemon, and runs a **native**
PHP, so it is the honest answer when what you need to test is an extension the WASM build does
not carry. PHP **7.4 to 8.5**.

```bash
zinnector dev                          # playground
zinnector dev --runtime docker         # native PHP + MariaDB
zinnector dev --php 8.1 --wp 6.7       # develop against a specific pair
zinnector dev --once                   # boot, report what is running, stop
```

Both serve the same files from the same project, so switching between them changes the engine
and nothing else. Neither is a fallback for the other — Docker has to be asked for by name,
because a developer who thinks they are on WASM and is actually on Docker has been given the
wrong answer by a tool trying to help.

> The Playground runtime is **downloaded on first use** (~570 MB, once, into the CLI's own
> cache) rather than shipped as a dependency: `@php-wasm` alone is 456 MB because it carries
> every PHP build from 5.2 to 8.5. `npm i -g zinnector` stays small, and a developer who only
> ever runs `zinnector sites` never downloads any of it.

---

## Everything else

```bash
zinnector sites                        # every site the key can see
zinnector status example.com           # everything the platform knows about one

zinnector php 8.3 --site example.com   # switch PHP
zinnector quota                        # disk, files and database vs what the plan grants
zinnector db                           # size, and single-use links into phpMyAdmin
zinnector logs --error                 # tail access and error logs
zinnector logs --build                 # the last deploy's build log

zinnector wp plugin list               # allow-listed WP-CLI, audited server-side
zinnector wp --commands                # what the platform will run

zinnector domains
zinnector dns list example.com
zinnector dns add example.com TXT _acme "token" --ttl 300
zinnector mail

zinnector backup                       # backups, retention, off-site state
zinnector backup now

zinnector bulk cache_purge --all       # one call to the platform, not one per site

zinnector ai "why is my deploy failing?"
```

`zinnector ai` runs on the platform against your own account, so it can see your sites and no
model key is ever stored on your machine. Asked from inside a project, it sends the project's
shape and site id — directory names and versions, never file contents.

---

## Scripting and CI

Human output goes to **stderr**, data goes to **stdout**, so `--json` pipes cleanly:

```bash
zinnector sites --json | jq -r '.[].primary_domain'
```

```yaml
- run: npm install -g zinnector
- run: zinnector check --strict
  env:
    ZINNECTOR_TOKEN: ${{ secrets.ZINN_API_KEY }}
```

`zinnector check` exits non-zero when it finds something, so it works as a pipeline gate.
`--strict` also fails when a comparison could not be made at all.

**Exit codes:** `0` success · `1` a finding or a refusal · `70` an internal error ·
`77` authentication or permission · `78` unsupported Node.

**Environment:** `ZINNECTOR_TOKEN` · `ZINNECTOR_API` · `ZINNECTOR_DEBUG=1` · `NO_COLOR`

---

## Your API key

Create one in the dashboard under **Settings → API keys**, then:

```bash
zinnector login                             # reads it from a prompt
echo "$ZINN_API_KEY" | zinnector login      # or from stdin, for CI
```

The key is **never read from the command line**, so it cannot end up in your shell history or
in a process listing. It is stored in your config directory with file mode `600`, and Zinnector
re-asserts those permissions on every write.

Keys are scoped: one can never carry a permission its creator does not hold. `zinnector whoami
--scopes` shows what yours carries.

---

## `zinnector.json`

Committed, so a colleague who clones the repository deploys to the same place without being
told. It holds no secret.

```json
{
  "name": "my-site",
  "site": "01a03f39-730a-7dc4-84b0-5d4f7582dd04",
  "php": "8.3",
  "wordpress": "latest",
  "runtime": "playground",
  "port": 9400
}
```

---

## Requirements

**Node 24.18.1 or newer.** Git, for `zinnector push`. Docker only if you ask for
`--runtime docker`.

## Licence

MIT. Built on the public [Zinn Digital API](https://zinndigital.com/developers) — every command
is a documented operation in the OpenAPI spec, so nothing here can do something the API cannot.

Zinn Digital® Ltd · [zinndigital.com](https://zinndigital.com)

---

## This repository

This is the source of [`zinnector`](https://www.npmjs.com/package/zinnector) — currently **v0.1.1**, MIT-licensed, requiring Node `>=24.18.1`.

It ships 11 command groups: `ai`, `auth`, `bulk`, `check`, `dev`, `domains`, `hosting`, `link`, `new`, `push`, `sites`.

Issues and pull requests are welcome here. The CLI is built on the public [Zinn Digital API](https://zinndigital.com/developers); nothing in it needs access to anything private.

© Zinn Digital® Ltd — Neil Lock — CEO, Zinn Digital® Ltd. `Zinn`, `Zinner` and `ZINNECTOR` are registered trade marks.

<!-- The footer above is generated from cli/package.json and cli/src/. Do not edit
     this file here: an edit is overwritten on the next sync, and a hand-maintained
     copy of a fact is how a public repo comes to advertise a version we do not ship. -->
