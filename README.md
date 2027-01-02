# Zinnector

**The Zinn Digital developer CLI.** Build a WordPress site on your own machine with nothing
installed but Node, check it against the hosting slot you are about to deploy to, and push.

```bash
npm install -g zinnector
```

Or with a package manager (both install the same npm release and follow every new one):

```bash
brew install zinn-digital/tap/zinnector        # Homebrew, macOS and Linux: `zinnector` and `zinn`

scoop bucket add zinn https://github.com/Zinn-Digital/scoop-bucket
scoop install zinn/zinnector                   # Scoop, Windows: `zinnector` and `zinn`
```

Free and MIT-licensed. `zinnector new` and `zinnector dev` need no account at all.

- **Docs on the web:** [zinndigital.com/zinnector](https://zinndigital.com/zinnector) ·
  [full command reference](https://zinndigital.com/developers/cli) ·
  [knowledge base](https://zinndigital.com/kb/zinnector-getting-started)
- **Source and issues:** [github.com/Zinn-Digital/zinnector](https://github.com/Zinn-Digital/zinnector)

---

## Requirements

| you need | why |
|---|---|
| **Node 24 or newer** — `node --version` | the CLI is written for it and refuses to start on anything older (exit code `78`) |
| **npm** — it comes with Node | used once, to download the WordPress runtime into Zinnector's own cache |
| git, only for `zinnector push` | deploys are driven from your repository |
| Docker, only if you ask for `--runtime docker` | the default runtime needs no Docker at all |

**Install Node 24 (LTS):** [nodejs.org/en/download](https://nodejs.org/en/download) — on Windows
`winget install OpenJS.NodeJS.LTS`, on macOS `brew install node@24`.

> **Seen `npm WARN EBADENGINE` while installing?** That is npm telling you your Node is older
> than the `>=24.18.1` this package declares. The install still completes, but the CLI will not
> run — `zinnector --version` prints *"Zinnector needs Node 24 or newer"* and exits `78`.
> Upgrade Node and run `npm install -g zinnector` again.

> **On Node 26 or newer?** The CLI itself runs fine. The WordPress runtime it downloads has a
> native module whose prebuilt binaries only exist for Node 24 and 25, so on first use
> Zinnector also fetches a Node 24 (about 30 MB, verified against nodejs.org's checksums) into
> its cache and runs the runtime on that. No compiler, no Visual Studio, nothing to do by hand.
> See [Troubleshooting](#troubleshooting) for what it looked like before 0.1.2.

---

## Test it works — two minutes, no account

Run these in order. What each one should print is under it; if yours differs, the
[Troubleshooting](#troubleshooting) section names the fix.

**1. The version.** Confirms the binary is on your `PATH` and your Node is new enough.

```bash
zinnector --version
```

```text
0.1.3
```

> The exact number is whatever npm currently serves — `npm view zinnector version` is the
> authority, and this README is not. What matters is that it prints *something*: if the
> command is not found, the install did not complete.

**2. The help.** Every command, exactly as the reference below lists them.

```bash
zinnector --help
```

```text
Zinnector — the Zinn Digital developer CLI

Build WordPress locally with nothing installed but Node, check it against the
hosting slot you are about to deploy to, and push.

  $ zinnector new my-site      scaffold a project
  $ zinnector dev              run it locally (no Docker required)
  …
Commands:
  new [options] [name]        scaffold a WordPress project you can run immediately
  dev [options]               run this project locally — no Docker required
  …
```

**3. Scaffold a site.** A project that boots immediately — no placeholder files.

```bash
zinnector new my-site
```

```text
Created my-site  ·  site
──────────────────────────

  + .gitignore
  + README.md
  + wp-content/mu-plugins/000-zinnector-dev.php
  + wp-content/plugins/.gitkeep
  + wp-content/themes/.gitkeep
  + zinnector.json

  php        8.3
  wordpress  latest
  runtime    playground

→ run it:
    cd my-site
    zinnector dev
```

**4. Run it.** The first time, Zinnector asks once before downloading the WordPress runtime
(about 570 MB — every PHP build from 5.2 to 8.5, kept in its own cache, never in your
project). Answer `Y`, or pass `--yes`.

```bash
cd my-site
zinnector dev
```

```text
● the local playground needs its WordPress runtime

  package  @wp-playground/cli@3.1.51
  size     ~570 MB, once — every PHP build from 5.2 to 8.5
  into     ~/.cache/zinnector/runtimes/playground/3.1.51
  needs    nothing else. No Docker, no MAMP, no PHP on your PATH.

  install it now? [Y/n] y
✔ WordPress runtime installed

my-site  ·  WordPress Playground (WASM, no Docker)
───────────────────────────────────────────────────

  serving    a WordPress project
  from       /home/you/my-site
  php        8.3
  wordpress  latest

✔ running at http://127.0.0.1:9400
  admin: http://127.0.0.1:9400/wp-admin  (already signed in)

  Ctrl-C to stop
```

**5. Open it.** Visit <http://127.0.0.1:9400> in a browser: a fresh WordPress site titled
*My WordPress Website*, served by PHP 8.3. <http://127.0.0.1:9400/wp-admin> opens the
dashboard already signed in. Drop a
plugin into `wp-content/plugins/` or a theme into `wp-content/themes/` and it is there on the
next reload — the runtime serves your project's directories directly.

**6. Prove the runtime is what it says.** `--once` boots, prints what is actually running,
and stops — the same measurement `zinnector check --probe` uses.

```bash
zinnector dev --once
```

```text
✔ runtime reported:
  php         8.3
  wordpress   not reported
  extensions  intl, redis, memcached
```

Everything above works without an account. The rest needs an API key — see
[Your API key](#your-api-key) — and a site on Zinn Digital hosting.

---

## The flow: create → dev → link → check → push

```bash
zinnector new my-site      # 1. scaffold a project that boots immediately
cd my-site
zinnector dev              # 2. a real WordPress, locally, with no Docker

zinnector login            # 3. once, when you have hosting
zinnector link             # 4. point the project at a slot (and connect its repository)
zinnector check            # 5. pre-flight: what will NOT match on the slot?
zinnector push             # 6. push your commits, deploy, watch it finish
```

`zinnector new` prints exactly this list when it finishes, so you never have to remember it.

### Why the middle one matters

You built on PHP 8.3. The slot runs 7.4. Nothing tells you until the site is white.

```text
$ zinnector check

Pre-flight — example.com  ·  01a00020-0000-7000-8000-000000000020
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

| check | against |
|---|---|
| PHP version | major gaps graded high, minor gaps lower — grading everything critical teaches people to skip the warning |
| PHP switchable | whether the slot can even move to the version you built on |
| PHP end of life | whether the slot runs something unsupported |
| PHP applied | whether the machine has confirmed the version, or merely been told |
| disk | your project's size against the headroom actually left, not against the plan |
| file count | separately — a WordPress tree can exhaust its inode allowance while well under its disk cap |
| WordPress | your working copy against the live install, and which way round |
| provisioning | whether the slot has finished being built |
| deploy path | whether a git repository is connected to push to |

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
zinnector dev --reset-runtime          # throw the installed runtime away and install it again
```

Both serve the same files from the same project, so switching between them changes the engine
and nothing else. Neither is a fallback for the other — Docker has to be asked for by name,
because a developer who thinks they are on WASM and is actually on Docker has been given the
wrong answer by a tool trying to help.

> The Playground runtime is **downloaded on first use** (~570 MB, once, into
> `~/.cache/zinnector/` — or `ZINNECTOR_CACHE_DIR`) rather than shipped as a dependency:
> `@php-wasm` alone is 456 MB because it carries every PHP build from 5.2 to 8.5.
> `npm i -g zinnector` stays small, and a developer who only ever runs `zinnector sites` never
> downloads any of it. The download is done by **your own npm, run as `node npm-cli.js`** — never
> through a shell, so a cache path with a space in it is still one path.

---

## Command reference

Generated from the CLI's own command definitions — the same objects `zinnector --help` prints
from — so this section cannot disagree with the tool you have installed. Outputs marked
*captured* were pasted from a real run of this version; the others show the exact shape the
command prints, with example values.

<!-- command-reference:start — generated by scripts/command-reference.mjs; do not edit by hand -->

Every command takes `-h, --help`. Global options, accepted before any command:

| option | what it does |
|---|---|
| `-V, --version` | print the version |
| `--profile <name>` | use a named credential profile |

### `zinnector new`

Scaffold a WordPress project you can run immediately.

```text
zinnector new [options] [name]
```

| argument | required | what it is |
|---|---|---|
| `name` | no | directory to create the project in, and the project's name — required unless --here |

| option | what it does | default |
|---|---|---|
| `-t, --template <kind>` | one of: site, plugin, theme | `"site"` |
| `--php <version>` | PHP version to develop against | `"8.3"` |
| `--wp <version>` | WordPress version for the local runtime | `"latest"` |
| `--runtime <name>` | playground or docker | `"playground"` |
| `--here` | scaffold into the current directory instead of a new one |  |

**Example**

```bash
zinnector new my-site
```

**What you see** — captured — 0.1.2 on Linux

```text
Created my-site  ·  site
──────────────────────────

  + .gitignore
  + README.md
  + wp-content/mu-plugins/000-zinnector-dev.php
  + wp-content/plugins/.gitkeep
  + wp-content/themes/.gitkeep
  + zinnector.json

  php        8.3
  wordpress  latest
  runtime    playground

→ run it:
    cd my-site
    zinnector dev

→ then, when you have a hosting slot:
    zinnector link     # point it at a site
    zinnector check    # pre-flight before you push
    zinnector push
```


### `zinnector dev`

Run this project locally — no Docker required.

```text
zinnector dev [options]
```

| option | what it does | default |
|---|---|---|
| `--php <version>` | PHP version to run (5.2–8.5 on playground, 7.4–8.5 on docker) |  |
| `--wp <version>` | WordPress version |  |
| `-p, --port <port>` | port to serve on |  |
| `--runtime <name>` | playground (default) or docker |  |
| `--login` | log in as admin automatically | `true` |
| `--no-login` | do not log in automatically |  |
| `--once` | boot, report what is running, then stop |  |
| `--yes` | install the local runtime without asking |  |
| `--reset-runtime` | delete the installed runtime and install it again |  |
| `-v, --verbose` | show the runtime's own output |  |

**Example**

```bash
cd my-site
zinnector dev
```

**What you see** — captured — 0.1.2. The first run asks once to download the WordPress runtime (~570 MB); pass --yes to skip the question

```text
my-site  ·  WordPress Playground (WASM, no Docker)
───────────────────────────────────────────────────

  serving    a WordPress project
  from       /home/you/my-site
  php        8.3
  wordpress  latest

✔ running at http://127.0.0.1:9400
  admin: http://127.0.0.1:9400/wp-admin  (already signed in)

  Ctrl-C to stop
```


### `zinnector login`

Sign in — with your own account in the browser, or with an API key.

```text
zinnector login [options]
```

| option | what it does | default |
|---|---|---|
| `--profile <name>` | store under a named profile (default: default) |  |
| `--api <url>` | API base URL | `"https://api.zinndigital.com"` |
| `--api-key` | paste a per-organisation API key instead of signing in as yourself |  |
| `--issuer <url>` | the sign-in service | `"https://auth.zinndigital.com/realms/zinn"` |
| `--no-browser` | print the sign-in link without trying to open a browser |  |

**Example**

```bash
zinnector login
```

**What you see** — the key is typed at the prompt, never on the command line. In CI, pipe it: echo "$ZINN_API_KEY" | zinnector login --profile ci

```text
Sign in to Zinn Digital  ·  https://api.zinndigital.com
────────────────────────────────────────────────────

  API key: ••••••••••••••••••••••••••••

✔ signed in as you@example.com (Acme Ltd) — profile “default”
→ next: zinnector sites
```


### `zinnector logout`

Forget a stored sign-in.

```text
zinnector logout [options]
```

| option | what it does | default |
|---|---|---|
| `--profile <name>` | which profile to forget (default: default) |  |

**Example**

```bash
zinnector logout
```

**What you see**

```text
✔ signed out of profile “default”
```


### `zinnector whoami`

Show who this CLI is signed in as, and what it can reach.

```text
zinnector whoami [options]
```

| option | what it does | default |
|---|---|---|
| `--profile <name>` | use a named profile |  |
| `--scopes` | list the permissions an API key carries |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector whoami --scopes
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Signed in  ·  https://api.zinndigital.com
──────────────────────────────────────────
account        you@example.com
as             a person, signed in through the browser
organisations  8 — listed below
mode           live
credential     profile “default”

  · Example Org  owner · 01a00000-0000-7000-8000-000000000000
  · Example Org· 01a00001-0000-7000-8000-000000000001
  · Example Org· 01a00002-0000-7000-8000-000000000002
  · Example Org· 01a00003-0000-7000-8000-000000000003
  · Example Org· 01a00004-0000-7000-8000-000000000004
  · Example Org· 01a00005-0000-7000-8000-000000000005
  · Example Org· 01a00006-0000-7000-8000-000000000006
  · Example Org· 01a00007-0000-7000-8000-000000000007

  scopes belong to API keys — a signed-in person acts with their ROLE in each organisation (shown above).
```


### `zinnector sites`

List the sites this key can see.

```text
zinnector sites [options] [command]
```

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |
| `--status <status>` | only sites in this status |  |

**Example**

```bash
zinnector sites
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Sites  ·  12
─────────────
domain          status  php      target  id
example-2.com   active  php —    fleet   01a00000-0000-7000-8000-000000000000
example-3.com   active  php —    fleet   01a00001-0000-7000-8000-000000000001
example-4.com   active  php —    fleet   01a00002-0000-7000-8000-000000000002
example-5.com   active  php 8.5  fleet   01a00003-0000-7000-8000-000000000003
example-6.com   active  php —    fleet   01a00004-0000-7000-8000-000000000004
example.com     active  php 8.4  fleet   01a00005-0000-7000-8000-000000000005
example-7.com   active  php —    fleet   01a00006-0000-7000-8000-000000000006
example-8.com   active  php 8.5  fleet   01a00007-0000-7000-8000-000000000007
example-9.com   active  php 8.5  fleet   01a00008-0000-7000-8000-000000000008
example-10.com  active  php 8.5  fleet   01a00009-0000-7000-8000-000000000009
example-11.com  active  php 8.5  fleet   01a00010-0000-7000-8000-000000000010
example-12.com  active  php 8.5  fleet   01a00011-0000-7000-8000-000000000011
```

#### `zinnector sites servers`

List the cloud servers this key can see.

```text
zinnector sites servers [options]
```

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector sites servers
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text

Servers  ·  1
───────────────
server      status  power    plan   zone
web-london  active  running  cx22   lon1
```


### `zinnector status`

Everything the platform knows about one site.

```text
zinnector status [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector status example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

example.com  ·  01a00000-0000-7000-8000-000000000000
────────────────────────────────────────────────────────────────────────
status         active
product line   footprint_free
stack          wordpress
region         fsn1
deploy target  fleet
plan           PBN 10

● PHP
version        8.4
can switch to  8.5, 8.4, 8.3, 8.2, 8.1, 8.0, 7.4

● Quota
disk      188 MB used of 500.0 GB
files     6,313 of 2,000,000
database  1 MB

● Deploy
status         building
target         fleet
repository     —
commit         —
live url       —
last deployed  2026-09-14T01:29:26.991511Z

● WordPress
version     7.1
up to date  yes
multisite   no
```


### `zinnector share`

Give one person access to ONE site — a developer, a designer, a client.

```text
zinnector share [options] <site> <email>
```

| argument | required | what it is |
|---|---|---|
| `site` | yes | the site to share — an id, primary domain or name |
| `email` | yes | who to give access to — they are emailed an invitation to accept |

| option | what it does | default |
|---|---|---|
| `--role <role>` | what they may do: viewer, editor, manager |  |
| `--reason <text>` | why they need it — kept with the grant for the audit trail |  |
| `--until <date>` | when access ends on its own (YYYY-MM-DD); omit for until-revoked |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector share example.com dev@agency.test --role editor --reason "rebuild the checkout"
```

**What you see** — the exact shape the command prints; your domains, ids and dates will differ

```text
Shared example.com  ·  01a00020-0000-7000-8000-000000000020
────────────────────────────────────────────────────────────

✔ invited dev@agency.test as editor
  They have no account yet, so an invitation has been emailed. Until they
  sign in and accept it they can see nothing; the moment they do, the site is theirs.

→ what they do next, on their own machine:
    npm i -g zinnector && zinnector login   # sign in as themselves
    zinnector clone example.com   # pull the files down
```


### `zinnector collaborators`

Who has been given access to a site, and whether they have accepted.

```text
zinnector collaborators [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector collaborators example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. the exact shape the command prints; your domains, ids and dates will differ

```text

Access to example.com  ·  3
───────────────────────────────────────────────────────────
who              role    status   ends  why                                          grant
dev@agency.test  viewer  revoked  —     Example Org— revoked immediately after       01a00000-0000-7000-8000-000000000000
dev@agency.test  viewer  revoked  —     Example Org— revoked at the end of the walk  01a00001-0000-7000-8000-000000000001
dev@agency.test  editor  revoked  —     Example Org— revoked at the end of the walk  01a00002-0000-7000-8000-000000000002
```


### `zinnector unshare`

Take a person's access to a site back — by email or grant id.

```text
zinnector unshare [options] <site> <who>
```

| argument | required | what it is |
|---|---|---|
| `site` | yes | the site to take access back on — an id, primary domain or name |
| `who` | yes | the person to remove — their email address, or the grant id from zinnector collaborators |

| option | what it does | default |
|---|---|---|
| `--yes` | do not ask |  |

**Example**

```bash
zinnector unshare example.com dev@agency.test --yes
```

**What you see** — the exact shape the command prints; your domains, ids and dates will differ

```text
✔ withdrew the invitation to dev@agency.test
```


### `zinnector invitations`

The invitations waiting for you, and accept one.

```text
zinnector invitations [options] [command]
```

**Example**

```bash
zinnector invitations
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. the exact shape the command prints; your domains, ids and dates will differ; with no subcommand it runs `list`

```text

Invitations  ·  0
──────────────────

● nothing waiting for you
```

#### `zinnector invitations list`

Invitations addressed to the account you are signed in as.

```text
zinnector invitations list [options]
```

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector invitations list
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. the exact shape the command prints; your domains, ids and dates will differ

```text

Invitations  ·  0
──────────────────

● nothing waiting for you
```

#### `zinnector invitations accept`

Accept an invitation — the site is yours the moment this returns.

```text
zinnector invitations accept [options] <id>
```

| argument | required | what it is |
|---|---|---|
| `id` | yes | the invitation id from zinnector invitations — a unique prefix of it is enough |

**Example**

```bash
zinnector invitations accept 01a00021-0000-7000-8000-000000000021
```

**What you see** — the exact shape the command prints; your domains, ids and dates will differ

```text
✔ you now have access to example.com
```


### `zinnector link`

Point this project at a hosting slot (and connect its repository).

```text
zinnector link [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--repo <owner/name>` | connect this repository to the site on the platform |  |
| `--provider <name>` | the connected account to deploy through: github_app, github or gitlab (default: the one your organisation has connected) |  |
| `--branch <name>` | branch a push deploys from |  |
| `--no-repo` | only write zinnector.json; do not touch the platform |  |

**Example**

```bash
zinnector link example.com --repo acme/example-site --branch main
```

**What you see**

```text
✔ this project deploys to example.com (01a00020-0000-7000-8000-000000000020)
  written to zinnector.json — commit it so everyone deploys to the same slot
✔ the platform will deploy acme/example-site (main)
→ next: zinnector check
```


### `zinnector pull`

Pull a hosted site's files into this project for local dev — and re-run to re-sync.

```text
zinnector pull [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--via <seam>` | auto (default), git, or backup | `"auto"` |
| `--fresh` | take a new backup rather than using the latest one (spends an on-demand slot) |  |
| `--max-age <hours>` | accept the latest backup if it is younger than this | `"24"` |
| `--full` | the whole document root, WordPress core included (default: wp-content only) |  |
| `--no-uploads` | leave wp-content/uploads (media) behind |  |
| `--no-database` | leave the site's database behind — take the files only |  |
| `--live-config` | also write wp-config.php — it holds the LIVE database credentials |  |
| `--clean` | empty wp-content before extracting, so deletions on the site are mirrored |  |
| `--dry-run` | say what would happen and stop |  |
| `--yes` | do not ask |  |

**Example**

```bash
zinnector pull
```

**What you see**

```text
Pull example.com  ·  01a00020-0000-7000-8000-000000000020
─────────────────────────────────────────────────────────────

● via git — the site syncs to its own repository and this is a clone of it
✔ fast-forwarded 3 commits 4f1c2a9b → 9d2e7c14

● not synced, and why
  ✖ database                     the local playground has its own; the site's is not copied
  ✖ offloaded media              objects in storage are not in the site's files
  ✖ anything outside the repository  only wp-content syncs

→ next: zinnector dev
```


### `zinnector clone`

Make a local project from a hosted site: clone its repository or pull its files.

```text
zinnector clone [options] <site> [dir]
```

| argument | required | what it is |
|---|---|---|
| `site` | yes | the hosted site to copy — an id, primary domain or name |
| `dir` | no | directory to create — defaults to the site's primary domain |

| option | what it does | default |
|---|---|---|
| `--via <seam>` | auto (default), git, or backup | `"auto"` |
| `--fresh` | take a new backup rather than using the latest one |  |
| `--full` | the whole document root, WordPress core included |  |
| `--no-uploads` | leave wp-content/uploads (media) behind |  |
| `--no-database` | leave the site's database behind — take the files only |  |
| `--live-config` | also write wp-config.php — it holds the LIVE database credentials |  |
| `--yes` | do not ask |  |

**Example**

```bash
zinnector clone client.example.com
```

**What you see**

```text
Clone client.example.com  ·  client.example.com
──────────────────────────────────────────────────────

✔ wrote client.example.com/zinnector.json (php 8.3, wordpress 6.7.1)
● via backup — the site does not sync to a repository
✔ downloaded 214 MB and extracted wp-content

● not synced, and why
  ✖ database                     the local playground has its own; the site's is not copied
  ✖ offloaded media              objects in storage are not in the site's files
  ✖ wp-config.php                holds the live database credentials (--live-config to write it)
  ✖ WordPress core               the runtime supplies the version the slot runs (--full to take it)

→ next: zinnector dev

→ run it:
    cd client.example.com
    zinnector dev
```


### `zinnector sync`

Two-way sync between a site's live files and its repository.

```text
zinnector sync [options] [command]
```

**Example**

```bash
zinnector sync --help
```

**What you see** — with no subcommand, `zinnector sync <site>` is `sync status`

```text
Usage: zinnector sync [options] [command]

two-way sync between a site's live files and its repository

  site → repository   zinnector sync run   commits the live files and pushes the branch
  repository → site   zinnector push       builds the branch and publishes it
```

#### `zinnector sync status`

Where two-way sync stands, and its last runs.

```text
zinnector sync status [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector sync status example.com
```

**What you see** — captured from a real run of 0.1.4 against a test site on 2026-09-12; the domain and ids are replaced with example values

```text
Two-way sync — example.com
──────────────────────────

repository   acme/example-site (main)
available    yes
sync         on
state        synced
last sync    2026-09-12T22:51:41.539832Z
note         Started from acme/example-site@main.

run        files       commit         when
synced     2 changed   da85d73cef5f   2026-09-12T22:52:10.117301Z
```

#### `zinnector sync on`

Turn two-way sync on (pushes nothing by itself).

```text
zinnector sync on [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--subdir <path>` | only sync this subdirectory of the site |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector sync on example.com
```

**What you see** — needs a repository connected on your own GitHub account; it pushes nothing by itself

```text
✔ two-way sync is on

Two-way sync — example.com
…
→ next: zinnector sync run
```

#### `zinnector sync off`

Turn two-way sync off.

```text
zinnector sync off [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--subdir <path>` | only sync this subdirectory of the site |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector sync off example.com
```

**What you see**

```text
✔ two-way sync is off
```

#### `zinnector sync run`

Commit the site's live files to its repository now.

```text
zinnector sync run [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector sync run example.com
```

**What you see** — captured from a real run of 0.1.4 against a test site on 2026-09-12; the domain and ids are replaced with example values. A run the repository has moved past is HELD instead: nothing is pushed or overwritten, the command exits 1 and names the next step

```text
✔ committed 2 changed files da85d73cef5f

Two-way sync — example.com
…
→ next: git pull in your clone
```

#### `zinnector sync resolve`

Clear a held sync by choosing which side wins.

```text
zinnector sync resolve [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--keep <side>` | site (commit the site on top) or repository (discard the site's unsynced changes) |  |
| `--yes` | do not ask |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector sync resolve example.com --keep repository --yes
```

**What you see** — captured from a real run of 0.1.4 against a test site on 2026-09-12; the domain and ids are replaced with example values. Without --yes it asks first, and refuses outright when there is no terminal to ask in

```text
✔ kept the repository

Two-way sync — example.com
…
state        synced
```


### `zinnector check`

Compare this project against the slot you are about to deploy to.

```text
zinnector check [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--probe` | boot the local runtime and MEASURE its php, rather than trusting zinnector.json |  |
| `--all` | show passing checks too |  |
| `--strict` | also fail when something could not be checked |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector check
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted — the run found a real mismatch (PHP 8.3 in the project against 8.4 on the slot), which is the whole point of the command

```text
→ reading the slot
  size excludes: .git

Pre-flight — example.com  ·  01a00000-0000-7000-8000-000000000000
────────────────────────────────────────────────────────────────────────

  local  php 8.4  3 files, 0.0 MB
  slot   php 8.4  target fleet
  local php is the version DECLARED in zinnector.json — run with --probe to measure it

  ? unknown   local php extensions could not be enumerated
      try zinnector dev --once

  ? unknown   wordpress versions could not be compared
      No WordPress version found in the working copy.
      try zinnector status

  7 passed  ·  2 could not be checked
```


### `zinnector push`

Pre-flight, push your commits, and deploy.

```text
zinnector push [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `-f, --force` | deploy even when pre-flight has findings |  |
| `--skip-checks` | do not run pre-flight at all |  |
| `--probe` | measure the local runtime during pre-flight instead of trusting zinnector.json |  |
| `--no-wait` | trigger the deploy and exit without watching it |  |
| `--no-git` | do not run git push; deploy whatever the platform already has |  |
| `--dry-run` | do everything except the deploy |  |

**Example**

```bash
zinnector push
```

**What you see**

```text
Deploy to example.com  ·  01a00020-0000-7000-8000-000000000020
───────────────────────────────────────────────────────────────

✔ pre-flight: 8 passed  ·  0 to look at  ·  2 could not be checked
→ pushing main (4f1c2a9b add the contact form)
✔ pushed
● deploy 7c0e… started — watching
✔ deployed 4f1c2a9b in 48s

  status    success
  commit    4f1c2a9b
  url       https://example.com
```


### `zinnector deploy`

Redeploy what the platform already has, without pushing.

```text
zinnector deploy [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--no-wait` | trigger and exit |  |

**Example**

```bash
zinnector deploy example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Redeploy example.com  ·  01a00000-0000-7000-8000-000000000000
────────────────────────────────────────────────────────────────────────
→ starting the deploy
✔ deploy started
```


### `zinnector deploys`

A site's deploy history.

```text
zinnector deploys [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |
| `-n, --limit <n>` | how many to show | `"10"` |

**Example**

```bash
zinnector deploys example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Deploys — example.com  ·  2
───────────────────────────────────────────────────────────
status  commit  branch  trigger  started                      message
live    —       —       manual   2026-09-14T09:06:39.685554Z  —
live    —       —       manual   2026-09-14T01:29:20.196957Z  —
```


### `zinnector apps`

Zinn® Deploy container apps: create, deploy from git or an image, logs, env, domains, rollback.

```text
zinnector apps [options] [command]
```

**Example**

```bash
zinnector apps
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text

Apps  ·  2
───────────
app                     status    plan       release   address
my-app                  running   ctr_free   r3        https://my-app-2c1edd.zinndeploy.app
shop-api                running   ctr_512m   r4        https://shop-api-936e52.zinndeploy.app
```

#### `zinnector apps list`

List the organisation's apps, their status and live address.

```text
zinnector apps list [options]
```

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps list --org 01a00022-0000-7000-8000-000000000022
```

**What you see** — --org names a client sub-account when the key reaches several

```text

Apps  ·  2
───────────
app                     status    plan       release   address
my-app                  running   ctr_free   r3        https://my-app-2c1edd.zinndeploy.app
shop-api                running   ctr_512m   r4        https://shop-api-936e52.zinndeploy.app
```

#### `zinnector apps create`

Create an app (nothing runs until its first deploy).

```text
zinnector apps create [options] <name>
```

| argument | required | what it is |
|---|---|---|
| `name` | yes | the app's name |

| option | what it does | default |
|---|---|---|
| `--plan <code>` | ctr_free, ctr_512m, ctr_1g, ctr_2g, ctr_4g or ctr_8g | `"ctr_free"` |
| `--port <n>` | the port the app listens on |  |
| `--health <path>` | health-check path, e.g. /healthz |  |
| `--store-files` | the app stores files: what it saves in /data stays after a deploy |  |
| `--location <place>` | where it runs, by code or city (default: Nuremberg) |  |
| `--env <KEY=value...>` | plain environment variables |  |
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps create my-app --port 8080
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text
✔ created my-app (ctr_free) · 01a00024-0000-7000-8000-000000000024
→ next: zinnector apps deploy my-app --git https://github.com/you/repo
```

#### `zinnector apps from-site`

Put a copy of a hosted site on Zinn® Deploy; the site itself does not change.

```text
zinnector apps from-site [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name (default: the linked site) |

| option | what it does | default |
|---|---|---|
| `--app <app>` | an app you already have (default: a new app) |  |
| `--plan <code>` | the plan of the new app | `"ctr_free"` |
| `--name <name>` | the name of the new app (default: the site's domain) |  |
| `--copy-env` | copy the site's build variables; the app keeps them as secrets |  |
| `--yes` | replace what the app named with --app shows now |  |
| `--no-wait` | return once the build is queued |  |
| `--timeout <minutes>` | how long to wait | `"20"` |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps from-site example.com
```

**What you see** — a real run of 2027-01-01, with --plan ctr_512m because the free app of that account was in use; the names are changed. --app <app> puts the site on an app you already have

```text
✔ example.com goes to example.com · https://example-com-9c6a0e.zinndeploy.app
  The site you have now does not change.
→ build #1 queued
→ build #1 building
→ build #1 succeeded
✔ build #1 succeeded
→ rolling out
✔ running · https://example-com-9c6a0e.zinndeploy.app
```

#### `zinnector apps status`

One app: status, release, address, plan, env names.

```text
zinnector apps status [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps status my-app
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text

my-app  ·  01a00024-0000-7000-8000-000000000024
───────────────────────────────────────────────
status        running
address       https://my-app-2c1edd.zinndeploy.app
plan          ctr_free
release       r3
port          8080
health path   —
auto deploy   on
domains       —
env           NODE_ENV
secrets       DATABASE_URL
```

#### `zinnector apps deploy`

Deploy a local folder (no git needed), build a public git repository, or deploy an image; every build starts clean.

```text
zinnector apps deploy [options] [target]
```

| argument | required | what it is |
|---|---|---|
| `target` | no | a local folder to deploy (e.g. .), or the app with --git / --image |

| option | what it does | default |
|---|---|---|
| `--app <app>` | the app to deploy a folder to (default: .zinn/app.json, else the folder's name) |  |
| `--git <url>` | a public git repository to build |  |
| `--ref <ref>` | branch, tag or commit to build |  |
| `--dockerfile <path>` | Dockerfile path, or zinn:auto to detect the stack | `"zinn:auto"` |
| `--image <ref>` | deploy this image instead of building |  |
| `--no-wait` | return once the build is queued |  |
| `--timeout <minutes>` | how long to wait | `"20"` |
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps deploy my-app --git https://github.com/you/repo
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation); zero-config (zinn:auto) unless --dockerfile names one; --image deploys a ready image instead

```text
→ build #1 queued
→ build #1 building
✔ build #1 succeeded
✔ running · https://my-app-2c1edd.zinndeploy.app
```

#### `zinnector apps builds`

An app's builds, newest first.

```text
zinnector apps builds [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps builds my-app
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text

Builds — my-app  ·  1
─────────────────────
build   status      source                         release   started
#1      succeeded   github.com/you/repo.git@main   r1        2026-12-23 19:45
```

#### `zinnector apps releases`

Every release of an app, newest first.

```text
zinnector apps releases [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps releases my-app
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text

Releases — my-app  ·  2
───────────────────────
release   status       image                                          created
r2        live         cr.zinndigital.com/c/…/my-app-2c1edd@9c55fcc666bc     2026-12-23 19:50
r1        superseded   cr.zinndigital.com/c/…/my-app-2c1edd@2e591e0c116b     2026-12-22 12:45
```

#### `zinnector apps rollback`

Go back to an earlier release (runs as a new release).

```text
zinnector apps rollback [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--to <release>` | the release number (default: the one before the live one) |  |
| `--org <id>` | the organisation (default: the key's own) |  |
| `-y, --yes` | do not ask |  |

**Example**

```bash
zinnector apps rollback my-app --to 1 --yes
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation); without --to it goes back to the release before the live one

```text
→ rolling out
✔ running · https://my-app-2c1edd.zinndeploy.app
```

#### `zinnector apps restart`

Restart the running release.

```text
zinnector apps restart [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps restart my-app
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ restarting my-app
```

#### `zinnector apps store-files`

Not open yet. Give an app you already have a storage disk: what it saves in /data stays.

```text
zinnector apps store-files [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `-y, --yes` | do not ask |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps store-files my-app --yes
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ my-app has a storage disk: files in /data stay after every deploy
```

#### `zinnector apps stop`

Stop an app until you start it again; its plan and price stay the same.

```text
zinnector apps stop [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `-y, --yes` | do not ask |  |

**Example**

```bash
zinnector apps stop my-app --yes
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ stopping my-app
  nothing is deleted; run it again with: zinnector apps start my-app
```

#### `zinnector apps start`

Start a stopped app: its newest release runs again.

```text
zinnector apps start [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps start my-app
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ starting my-app
  see when it is running: zinnector apps status my-app
```

#### `zinnector apps move`

Move an app to another location; an app can move once every 30 days.

```text
zinnector apps move [options] <app> [location]
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |
| `location` | no | the new location, by code or city (default: show where it can go) |

| option | what it does | default |
|---|---|---|
| `--secrets-from-env` | take the app's secrets from environment variables of the same names |  |
| `--org <id>` | the organisation (default: the key's own) |  |
| `-y, --yes` | do not ask |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps move my-app singapore --yes
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ my-app runs in Singapore
```

#### `zinnector apps logs`

The tail of an app's live output, per pod.

```text
zinnector apps logs [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `-n, --lines <n>` | how many lines per pod | `"100"` |
| `--previous` | the output of the previous (crashed) container |  |
| `--release <n>` | what this release printed, kept for 30 days |  |
| `--part <part>` | with --release: failed, last or start |  |
| `-f, --follow` | keep printing new output as it is written, until Ctrl-C |  |
| `-s, --search <words>` | only lines with all these words, in any case |  |
| `--errors` | only lines that report a failure, with their stack traces |  |
| `--since <time>` | only lines from then on: 15m, 2h or 3d ago, or a date and time |  |
| `--until <time>` | only lines up to then, written like --since |  |
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps logs my-app -n 3
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text
── my-app-2c1edd-5f6f74f599-7wskf
2026-12-23T19:50:35.200184983Z zinn:auto serving public on :8080
```

#### `zinnector apps env`

An app's environment: plain variables and write-only secrets.

```text
zinnector apps env [options] [command]
```

**Example**

```bash
zinnector apps env my-app
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text

Environment — my-app
───────────────────
NODE_ENV       production
DATABASE_URL   (secret)
```

##### `zinnector apps env list`

Plain variables with values, secrets by name only.

```text
zinnector apps env list [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps env list my-app --json
```

**What you see** — the same as `zinnector apps env`; secret values are never returned

```text
{
  "env": { "NODE_ENV": "production" },
  "secrets": ["DATABASE_URL"]
}
```

##### `zinnector apps env set`

Set variables; --secret stores them write-only. The app restarts to pick them up.

```text
zinnector apps env set [options] <app> <pairs...>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |
| `pairs...` | yes | KEY=value pairs |

| option | what it does | default |
|---|---|---|
| `--secret` | store as secrets (values are never shown again) |  |
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps env set my-app DATABASE_URL=postgres://… --secret
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation); the app restarts on a new release to pick it up

```text
✔ set DATABASE_URL on my-app (secret)
```

##### `zinnector apps env unset`

Remove variables or secrets.

```text
zinnector apps env unset [options] <app> <keys...>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |
| `keys...` | yes | variable names |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps env unset my-app NODE_ENV DATABASE_URL
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text
✔ removed NODE_ENV, DATABASE_URL from my-app
```

#### `zinnector apps domains`

An app's custom domains.

```text
zinnector apps domains [options] [command]
```

**Example**

```bash
zinnector apps domains my-app
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text

Domains — my-app
───────────────
built-in   my-app-2c1edd.zinndeploy.app
custom     app.example.com
```

##### `zinnector apps domains list`

The app's address and custom domains.

```text
zinnector apps domains list [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps domains list my-app
```

**What you see** — the same as `zinnector apps domains`

```text

Domains — my-app
───────────────
built-in   my-app-2c1edd.zinndeploy.app
```

##### `zinnector apps domains add`

Attach a custom domain (paid plans).

```text
zinnector apps domains add [options] <app> <domain>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |
| `domain` | yes | e.g. app.example.com (point a CNAME at the target this command prints) |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps domains add my-app app.example.com
```

**What you see** — your own domain comes with a paid plan; a free app is told so and offered the upgrade

```text
✔ app.example.com added to my-app
→ point a CNAME for app.example.com at my-app-2c1edd.zinndeploy.app
```

##### `zinnector apps domains rm`

Detach a custom domain.

```text
zinnector apps domains rm [options] <app> <domain>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |
| `domain` | yes | the custom domain to remove |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps domains rm my-app app.example.com
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ app.example.com removed from my-app
```

#### `zinnector apps previews`

Preview apps, one per pull request: list them, turn them on or off.

```text
zinnector apps previews [options] [command]
```

**Example**

```bash
zinnector apps previews my-app
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text

Previews — my-app  on
─────────────────────
pull request   status    commit    address
#12            running   3f9c2ab   https://my-app-2c1edd-pr12.zinndeploy.app
```

##### `zinnector apps previews list`

The app's open pull request previews and their addresses.

```text
zinnector apps previews list [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the production app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps previews list my-app
```

**What you see** — the same as `zinnector apps previews`

```text

Previews — my-app  on
─────────────────────
pull request   status    commit    address
#12            running   3f9c2ab   https://my-app-2c1edd-pr12.zinndeploy.app
```

##### `zinnector apps previews on`

Build a preview app for every pull request (the default).

```text
zinnector apps previews on [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the production app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps previews on my-app
```

**What you see** — previews need a paid plan; each pull request from the same repository gets its own app

```text
✔ pull request previews on for my-app
```

##### `zinnector apps previews off`

Stop building previews and remove the open preview apps now.

```text
zinnector apps previews off [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the production app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps previews off my-app
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ pull request previews off for my-app
```

#### `zinnector apps db`

Managed databases for an app: list them, attach one, detach it.

```text
zinnector apps db [options] [command]
```

**Example**

```bash
zinnector apps db
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text

Managed databases  1
──────────────────────
name     engine          status      address
orders   PostgreSQL 18   available   db-a7df3c13c062e672.db.zinndigital.com:34001
```

##### `zinnector apps db list`

The account's managed databases (attach one with: zinnector apps db add).

```text
zinnector apps db list [options]
```

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps db list
```

**What you see** — the same as `zinnector apps db`

```text

Managed databases  1
──────────────────────
name     engine          status      address
orders   PostgreSQL 18   available   db-a7df3c13c062e672.db.zinndigital.com:34001
```

##### `zinnector apps db add`

Attach a managed PostgreSQL, MySQL or Redis database: opens it to your apps, stores the connection string as a secret and ships the CA. The app restarts to pick it up.

```text
zinnector apps db add [options] <app> [database]
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |
| `database` | no | the database, by name or id (default: your only PostgreSQL one) |

| option | what it does | default |
|---|---|---|
| `--as <NAME>` | the secret's name in the app (default: REDIS_URL for Redis, else DATABASE_URL) |  |
| `--replace` | replace a secret that already uses the name; its old value is kept and comes back on `apps db remove` |  |
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps db add my-app orders
```

**What you see** — the password is stored on the server, never printed; the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text
✔ orders attached to my-app as DATABASE_URL (secret)
  allowed from 203.0.113.25; the app restarts to pick it up
```

##### `zinnector apps db remove`

Detach a managed database from an app: removes its connection string and, when no other app uses it, closes it to your apps. The database and its data are kept. The app restarts.

```text
zinnector apps db remove [options] <app> <database>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |
| `database` | yes | the attached database, by name or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps db remove my-app orders
```

**What you see**

```text
✔ orders detached from my-app: DATABASE_URL removed
  the database and its data are kept; the app restarts
```

#### `zinnector apps diagnose`

Why the newest build or run failed, and the steps to fix it.

```text
zinnector apps diagnose [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector apps diagnose my-app
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text
{
  "status": "running",
  "stage": "none",
  "cause": "",
  "fix": []
}
```

#### `zinnector apps usage`

This month's metered usage against the plan's limits.

```text
zinnector apps usage [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps usage my-app
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation)

```text
{
  "period": "2026-12-01",
  "throttled": false,
  "meters": { "requests": { "used": 630, "limit": 1500000, "pct": 0 } }
}
```

#### `zinnector apps live`

Live updates: show, turn on or off, replace the key, or send one.

```text
zinnector apps live [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--on` | turn live updates on (the app restarts once) |  |
| `--off` | turn live updates off (the app restarts once) |  |
| `--new-key` | replace the app's send key (the app restarts once) |  |
| `--send <name>` | tell every open page that this name changed; everyone can read it |  |
| `--org <id>` | the organisation (default: the key's own) |  |

**Example**

```bash
zinnector apps live my-app
```

**What you see** — captured from a real run of this command against production on 2026-12-29 (TEST organisation, live updates off), app name and address substituted

```text
{
  "available": true,
  "reason": "",
  "enabled": false,
  "stopped": false,
  "script_tag": "<script src=\"/_zinn/live/client.js\" defer></script>",
  "client_url": "https://my-app.zinndeploy.app/_zinn/live/client.js",
  "counted": true,
  "pages": 0,
  "pages_limit": 1000,
  "sent_month": 0,
  "delivered_month": 0,
  "delivered_month_limit": 5000000,
  "paused": false
}
```

#### `zinnector apps delete`

Delete an app and everything it runs.

```text
zinnector apps delete [options] <app>
```

| argument | required | what it is |
|---|---|---|
| `app` | yes | the app, by name, host or id |

| option | what it does | default |
|---|---|---|
| `--org <id>` | the organisation (default: the key's own) |  |
| `-y, --yes` | do not ask |  |

**Example**

```bash
zinnector apps delete my-app --yes
```

**What you see** — captured from a real run of 0.1.9 against production on 2026-12-23 (TEST organisation); without --yes it asks, and refuses when nobody is there to answer

```text
✔ my-app deleted
```


### `zinnector php`

Show or switch a site's PHP version.

```text
zinnector php [options] [version]
```

| argument | required | what it is |
|---|---|---|
| `version` | no | the PHP version to switch the site to, e.g. 8.4 — omit to show the current one |

| option | what it does | default |
|---|---|---|
| `-s, --site <site>` | site id or domain |  |
| `--list` | list the versions the platform offers |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector php 8.3 --site example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. with no version it shows the current one; --list shows what the platform offers for this site's product line

```text

PHP — example.com
──────────────────────────────────────────────────────
version        8.4
can switch to  8.5, 8.4, 8.3, 8.2, 8.1, 8.0, 7.4
```


### `zinnector quota`

Disk, files and database usage against what the plan grants.

```text
zinnector quota [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector quota example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Quota — example.com
────────────────────────────────────────────────────────
disk used      188 MB
disk limit     500.0 GB
disk granted   500 GB  (per_site)
files used     6,313
file limit     2,000,000
database       1 MB

  “limit” is what is enforced today; “granted” is what the plan says.
```


### `zinnector db`

Database size, and single-use links into phpMyAdmin and the file manager.

```text
zinnector db [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector db example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. the phpMyAdmin and file-manager links are single-use and expire; do not paste them anywhere

```text

Database — example.com
───────────────────────────────────────────────────────────
size    1 MB
tables  14

  single-use links, valid for one visit:
  phpMyAdmin    https://pma.example.com/signon.php?t=<single-use>
  file manager  https://files.example.com/signon.php?t=<single-use>
```


### `zinnector logs`

Tail a site's access and error logs.

```text
zinnector logs [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--access` | only the access log |  |
| `--error` | only the error log |  |
| `--build` | the build log of the most recent deploy instead |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector logs example.com --error
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. --access for the access log, --build for the last deploy's build log (a site not built by a build provider shows the deploy's own steps); with no flag both site logs are shown, and a log that could not be read says so instead of looking empty

```text

Error log — example.com
────────────────────────────────────────────────────────────

2026-09-14 11:06:07.153643 [NOTICE] [1929978] [T0] [config:vhost:zcaffb6eec5abbdab03fb9b2d62a15:epsr:lsphp-zcaffb6eec5abbdab03fb9b2d62a15]'Process Limit' probably is too low, adjust the limit to: 640.
2026-09-14 11:06:37.873060 [INFO] [1929982] [T0] [lsphp-zcaffb6eec5abbdab03fb9b2d62a15] add child process pid: 1933036, procinfo: 0x5555561cfe30
```


### `zinnector wp`

Run an allow-listed WP-CLI command on a site.

```text
zinnector wp [options] [command...]
```

| argument | required | what it is |
|---|---|---|
| `command...` | no | the WP-CLI command and its arguments, e.g. plugin list — omit it with --commands |

| option | what it does | default |
|---|---|---|
| `-s, --site <site>` | site id or domain |  |
| `--commands` | list what the platform will run |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector wp plugin list --site example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. the allow-list is served by the platform — zinnector wp --commands prints it

```text
name	status	update	version	update_version	auto_update
akismet	inactive	none	5.7.2		off
hello	inactive	none	1.7.2		off
imunify-security	active	none	4.1.0		off
litespeed-cache	active	none	7.9.1		off
redis-cache	active	none	2.8.0		off
zinn-cache	active	none	1.2.2		off
object-cache.php	dropin				off
```


### `zinnector backup`

List and take site backups.

```text
zinnector backup [options] [command]
```

**Example**

```bash
zinnector backup list example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. `backup` on its own prints its subcommands; see `backup list` and `backup now` below

```text

Backups — example.com  ·  3
───────────────────────────────────────────────────────────
status  taken                        size    id
stored  2026-09-14T09:06:39.918280Z  4.7 MB  01a00000-0000-7000-8000-000000000000
stored  2026-09-14T01:29:20.403161Z  36 MB   01a00001-0000-7000-8000-000000000001
stored  2026-09-14T01:29:15.898099Z  36 MB   01a00002-0000-7000-8000-000000000002

daily backups   on
retention       30 days
off-site copy   yes
on-demand left  2 of 3
```

#### `zinnector backup list`

List a site's backups and what its plan grants.

```text
zinnector backup list [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector backup list example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Backups — example.com  ·  3
───────────────────────────────────────────────────────────
status  taken                        size    id
stored  2026-09-14T09:06:39.918280Z  4.7 MB  01a00000-0000-7000-8000-000000000000
stored  2026-09-14T01:29:20.403161Z  36 MB   01a00001-0000-7000-8000-000000000001
stored  2026-09-14T01:29:15.898099Z  36 MB   01a00002-0000-7000-8000-000000000002

daily backups   on
retention       30 days
off-site copy   yes
on-demand left  2 of 3
```

#### `zinnector backup now`

Take an on-demand backup.

```text
zinnector backup now [options] [site]
```

| argument | required | what it is |
|---|---|---|
| `site` | no | a site id, primary domain or name — defaults to the site linked in zinnector.json |

**Example**

```bash
zinnector backup now example.com
```

**What you see**

```text
✔ backup started — zinnector backup list example.com shows it when it completes
```


### `zinnector domains`

List the domains this key can see.

```text
zinnector domains [options]
```

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector domains
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Domains  ·  1
──────────────
domain       status     ownership  renewal        expires
example.com  connected  connected  no auto-renew  —
```


### `zinnector dns`

Read and change DNS records.

```text
zinnector dns [options] [command]
```

**Example**

```bash
zinnector dns list example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. `dns` on its own prints its subcommands; see `dns list`, `dns add` and `dns rm` below

```text

DNS — example.com  ·  1 records
────────────────────────────────────────
type  name          value               ttl
TXT   w4357-verify  zinn-w4357-updated  ttl 3600
```

#### `zinnector dns list`

List a domain's DNS records.

```text
zinnector dns list [options] <domain>
```

| argument | required | what it is |
|---|---|---|
| `domain` | yes | the domain, by name or id |

| option | what it does | default |
|---|---|---|
| `--type <type>` | only records of this type |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector dns list example.com
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

DNS — example.com  ·  1 records
────────────────────────────────────────
type  name          value               ttl
TXT   w4357-verify  zinn-w4357-updated  ttl 3600
```

#### `zinnector dns add`

Create a DNS record.

```text
zinnector dns add [options] <domain> <type> <name> <value>
```

| argument | required | what it is |
|---|---|---|
| `domain` | yes | the domain, by name or id |
| `type` | yes | record type: A, AAAA, CNAME, MX, TXT, SRV, … |
| `name` | yes | the record name — @ for the domain itself, or a subdomain label |
| `value` | yes | what the record points at — an address, a hostname or text |

| option | what it does | default |
|---|---|---|
| `--ttl <seconds>` | time to live | `"3600"` |
| `--priority <n>` | priority, for MX and SRV |  |
| `--proxied` | route through the CDN |  |
| `-y, --yes` | do not ask |  |

**Example**

```bash
zinnector dns add example.com TXT _acme "token" --ttl 300
```

**What you see** — the record is shown and confirmed before it is written; pass --yes to skip the question

```text
Add a DNS record to example.com
───────────────────────────────

  type   TXT
  name   _acme
  value  "token"
  ttl    300

  create it? [y/N] y
✔ created TXT _acme
```

#### `zinnector dns rm`

Delete a DNS record.

```text
zinnector dns rm [options] <domain> <recordId>
```

| argument | required | what it is |
|---|---|---|
| `domain` | yes | the domain, by name or id |
| `recordId` | yes | the record id, as zinnector dns list prints it |

| option | what it does | default |
|---|---|---|
| `-y, --yes` | do not ask |  |

**Example**

```bash
zinnector dns rm example.com rec_7f3a
```

**What you see**

```text
⚠ deleting A @ 203.0.113.10 from example.com
  delete it? [y/N] y
✔ deleted
```


### `zinnector mail`

List mail services.

```text
zinnector mail [options] [command]
```

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector mail
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted

```text

Mail services  ·  0
────────────────────

● no mail services
```

#### `zinnector mail boxes`

List the mailboxes on a domain.

```text
zinnector mail boxes [options] <domain>
```

| argument | required | what it is |
|---|---|---|
| `domain` | yes | the domain, e.g. example.com |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector mail boxes example.com
```

**What you see** — the exact SHAPE the command prints (headings, columns, messages) with example values; not yet captured against production

```text

Mailboxes — example.com  ·  1
─────────────────────────────────
address         status  used
hi@example.com  active  12/5120 MB
```


### `zinnector bulk`

Run one operation across many sites (cache_purge, malware_scan, block_ip).

```text
zinnector bulk [options] <operation>
```

| argument | required | what it is |
|---|---|---|
| `operation` | yes | what to run on every selected site: cache_purge, malware_scan or block_ip |

| option | what it does | default |
|---|---|---|
| `--all` | every site this key can see |  |
| `--site <site...>` | specific sites, by id or domain |  |
| `--status <status>` | every site in this status |  |
| `-y, --yes` | do not ask |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector bulk cache_purge --all
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. one call to the platform for the whole selection, not one per site; the selection is shown and confirmed first

```text

Bulk cache_purge  ·  1 sites
─────────────────────────────

·   example.com

→ running cache_purge
✔ cache_purge accepted for 1 sites

  The platform runs this asynchronously; results appear per site in the dashboard.
```


### `zinnector ai`

Ask the Zinn Digital assistant, with this project as context.

```text
zinnector ai [options] <question...>
```

| argument | required | what it is |
|---|---|---|
| `question...` | yes | what you want to ask, in plain words — quoting it is optional |

| option | what it does | default |
|---|---|---|
| `-s, --site <site>` | ask about a particular site |  |
| `--org <id>` | the organisation to ask as, when your account belongs to more than one |  |
| `--no-context` | do not send anything about the local project |  |
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector ai "why is my deploy failing?"
```

**What you see** — captured from a real run of 0.1.5 against production on 2026-09-14; domains, ids and single-use links substituted. The assistant answers in the ACCOUNT's language — this account's locale is Arabic, so the captured answer is Arabic to an English question

```text
→ thinking

Zinn Digital assistant
────────────────────────────

  هذا مشروع WordPress تم إنشاؤه بواسطة Zinnector® (مُهيّأ على PHP 8.4، أحدث
  إصدار WordPress، وبيئة تشغيل playground)؛ لتشغيله محلياً، انتقل إلى مجلده
  وشغّل الأمر: cd <اسم-المشروع> ثم zinnector dev، وسيقوم بتشغيل موقع WordPress
  حقيقي على جهازك دون الحاجة إلى Docker.

  sources:
    · https://zinndigital.com/kb/zinnector-getting-started
    · https://zinndigital.com/kb/zinnector-local-development
```


### `zinnector mcp`

Run a stdio bridge to the hosted MCP server — for Claude Desktop and other local-only clients.

```text
zinnector mcp [options]
```

**Example**

```bash
ZINN_MCP_TOKEN=zmcp_live_… zinnector mcp
```

**What you see** — started BY an AI client such as Claude Desktop, never by hand — it speaks MCP on stdin and stdout. Proven from Claude Code 2.1.270 against the live server on 2026-09-12

```text
zinnector 0.1.4: MCP bridge to https://api.zinndigital.com/v1/mcp
```


### `zinnector api`

Call any API operation by its operationId (generated from the OpenAPI spec).

```text
zinnector api [options] [command]
```

**Example**

```bash
zinnector api call listSites -q status=active --dry-run
```

**What you see** — the exact shape the command prints (the request it would send), from the source; the operation list is generated from the OpenAPI spec

```text
{
  "method": "GET",
  "path": "/v1/sites",
  "query": {
    "status": "active"
  }
}
```

#### `zinnector api list`

List the API operations.

```text
zinnector api list [options] [text]
```

| argument | required | what it is |
|---|---|---|
| `text` | no | only operations whose id, path, tag or summary contain this |

| option | what it does | default |
|---|---|---|
| `--json` | machine-readable output |  |

**Example**

```bash
zinnector api list dns
```

**What you see** — the exact SHAPE the command prints, with example rows; every operation in the OpenAPI spec is listed

```text
API operations  ·  12
──────────────────────────
operation        method  path                                summary
createDnsRecord  POST    /v1/domains/{domainId}/dns/records  Create a DNS record.
```

#### `zinnector api call`

Call one operation and print the JSON response.

```text
zinnector api call [options] <operationId>
```

| argument | required | what it is |
|---|---|---|
| `operationId` | yes | the operationId from `zinnector api list` |

| option | what it does | default |
|---|---|---|
| `-p, --path <name=value>` | a path parameter (repeatable) | `[]` |
| `-q, --query <name=value>` | a query parameter (repeatable) | `[]` |
| `-d, --data <json\|@file\|->` | the request body |  |
| `--org <id>` | act for this organisation (sent as the organisation header) |  |
| `--dry-run` | print the request instead of sending it |  |

**Example**

```bash
zinnector api call createDnsRecord -p domainId=<id> -d @record.json
```

**What you see** — the exact SHAPE the command prints: the JSON response of the operation, unchanged

```text
{
  "id": "rec_123",
  "type": "A",
  "name": "www"
}
```


<!-- command-reference:end -->

<!-- Feature sections: add one `##` per feature below this line, above "Scripting and CI". -->

---

## Working on a site somebody shared with you

An owner can give you **one site** — not their whole account — from the site's Security tab, or
with `zinnector share`. You then work on it as yourself:

```bash
npm install -g zinnector
zinnector login                       # a code appears; sign in with YOUR account in the browser
zinnector sites                       # only the sites shared with you
zinnector clone client.example.com    # the files, into ./client.example.com
cd client.example.com && zinnector dev
```

If the owner shared the site before you had an account, `zinnector login` shows the invitation
and accepts it for you. Everything you do is recorded under your name, and the owner can take the
access back at any time — effective on your next command, whatever token you hold.

What you can do is the role you were given: **viewer** reads the site, its logs and its backups
list; **editor** adds deploys, cache, PHP version, plugins, themes, wp-admin and `zinnector pull`;
**manager** adds restores, SSL, CDN and imports. No role can delete the site, see billing, or reach
anything else the owner hosts — a request that names any other site answers `404`.

---

## Pulling a site's files down

```bash
zinnector pull                   # into the linked project; run it again to re-sync
zinnector pull --fresh           # take a new backup first
zinnector pull --no-uploads      # skip media
zinnector clone example.com      # a new project from a hosted site
```

Two ways, and the tool picks the honest one:

- **git** — the site syncs to its own repository (Deploy → Two-way sync, free) and this project
  is a clone of it. The platform commits the live files, then `pull` fast-forwards. Exact and
  incremental. A held sync (the repository and the site both moved) stops here with both commits
  named; nothing is overwritten on either side.
- **backup** — otherwise. The newest backup (or a fresh one) is downloaded and `wp-content` is
  taken out of it, into the same `wp-content`-shaped project `zinnector new` creates.

**What is NOT synced — printed on every run:** the database (the local playground has its own),
media offloaded to object storage, `wp-config.php` (live credentials; `--live-config` if you
really need it) and WordPress core (the runtime supplies the slot's version; `--full` to take it).

---

## Giving a developer access

```bash
zinnector share client.example.com dev@studio.example --role editor --reason "Theme rebuild" --until 2026-12-31
zinnector collaborators client.example.com
zinnector unshare client.example.com dev@studio.example
```

They see that site and nothing else you host. No account yet? They are emailed an invitation and
the site is theirs the moment they accept.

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

**Environment:** `ZINNECTOR_TOKEN` · `ZINNECTOR_API` · `ZINNECTOR_DEBUG=1` ·
`ZINNECTOR_CACHE_DIR` · `ZINNECTOR_CONFIG_DIR` · `NO_COLOR`

---

## Signing in

Two ways in, and they mean different things:

```bash
zinnector login                             # as YOURSELF — a code, a browser, your account
zinnector login --api-key                   # with a per-organisation API key, from a prompt
echo "$ZINN_API_KEY" | zinnector login      # or from stdin, for CI
```

Signing in as yourself is what a developer working on a shared site does: the CLI then sees
exactly the sites that were shared with you, and every action is recorded under your name. An
API key belongs to a whole organisation and is never narrowed to one site — right for CI and for
scripting your own estate, wrong for a contractor. Create one under **Settings → API keys**.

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
  "site": "01a00020-0000-7000-8000-000000000020",
  "php": "8.3",
  "wordpress": "latest",
  "runtime": "playground",
  "port": 9400
}
```

---

## Troubleshooting

**`spawn EINVAL` right after accepting the runtime install (Windows).** A bug in Zinnector
0.1.0 and 0.1.1: on Windows the installer ran `npm.cmd` by name, which Node has refused to spawn
without a shell since its fix for CVE-2024-27980. **Fixed in 0.1.2** — npm is now run as
`node npm-cli.js`, the same on every platform. `npm install -g zinnector@latest` and run
`zinnector dev` again.

**`npm WARN EBADENGINE` on install, or `Zinnector needs Node 24 or newer`.** Your Node is
older than 24. Install the current LTS from [nodejs.org](https://nodejs.org/en/download) and
reinstall Zinnector. `node --version` must print `v24` or higher.

**`gyp ERR!` / "You need to install Visual Studio" / "Building from source with node-gyp"
while the runtime installs.** Your Node has no prebuilt binary for the runtime's native
module (Node 26 and newer, as of September 2026). **Fixed in 0.1.2**: Zinnector fetches a
Node 24 for the runtime alone and never compiles anything. If you still see it, run
`zinnector dev --reset-runtime` so the half-finished install is thrown away first.

**`EPERM` warnings from npm while it cleans up (Windows).** Usually an antivirus or an
indexer holding a file open under `node_modules`. The install is retried on the next run;
`zinnector dev --reset-runtime` starts from a clean directory.

**"the local playground exited before it was ready" or never becomes ready.** Run
`zinnector dev --verbose` to see the runtime's own output. Port in use? `zinnector dev
--port 9401`. A runtime that installed but will not boot: `zinnector dev --reset-runtime`.

**Behind a proxy or a registry mirror.** The runtime is fetched with your own npm, so
`npm config set proxy …` / `registry …` apply. The Node 24 download (Node 26+ only) comes
from `https://nodejs.org/dist/` and honours `HTTPS_PROXY`.

**Still stuck?** Run the failing command with `ZINNECTOR_DEBUG=1` and open an issue at
[github.com/Zinn-Digital/zinnector/issues](https://github.com/Zinn-Digital/zinnector/issues)
with the output, your `node --version` and your operating system.

---

## Licence

MIT. Built on the public [Zinn Digital API](https://zinndigital.com/developers) — every command
is a documented operation in the OpenAPI spec, so nothing here can do something the API cannot.

Zinn Digital® Ltd · [zinndigital.com](https://zinndigital.com)

## zinn — Zinn Deploy apps

Installing `zinnector` also installs `zinn`, for Zinn Deploy container apps:

```sh
zinn login
zinn deploy        # build the pushed branch of this repo and release it
zinn dev           # run it locally with the live app's environment
zinn deploy --app <id>   # deploy into an app you already have
```

Run `zinn --help` for every option.

---

## This repository

⚙️ **Generated.** This repo is a mirror of `cli/` in Zinn Digital's platform monorepo,
published by `scripts/cli-repo-sync.py`. Edits made here are overwritten by the next
sync — open an issue or a pull request and we will land it upstream.

This is the source of [`zinnector`](https://www.npmjs.com/package/zinnector) —
currently **v0.1.24**, MIT-licensed, requiring
Node `>=24.24.0`.

It ships 18 command groups: `ai`, `api`, `apps`, `auth`, `bulk`, `check`, `dev`, `domains`, `estate`, `hosting`, `link`, `mcp`, `new`, `pull`, `push`, `share`, `sites`, `sync`.

Issues and pull requests are welcome here. The CLI is built on the public
[Zinn Digital API](https://zinndigital.com/developers); nothing in it needs access to
anything private.

