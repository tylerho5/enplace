# enplace

Every coding agent stores skills, MCP servers, and plugins in a different path and format. `enplace` manages them from a git repository you own, holding your skill folders and one policy file, `enplace.toml`. It supports Claude Code, Codex, Pi, the Antigravity CLI (`agy`), and generic `.agents/skills` and `.mcp.json` agents on macOS, Linux, and Windows, with optional cross-device sync for agent memory and instruction files.

## How it works

`enplace` renders each agent's local configuration from your skills repo, captures local agent additions back into it, and carries changes between devices through git.

```mermaid
flowchart LR
  Other["Other devices (via git)"] <--> Repo

  subgraph Repo["Your skills git repo"]
    Policy["enplace.toml"]
    Library["Skill folders"]
  end

  Sources["Upstream skill repos"] --> Sync
  Repo <--> Sync["enplace sync"]

  Sync <--> Claude["Claude Code (~/.claude)"]
  Sync <--> Codex["Codex (~/.codex)"]
  Sync <--> Pi["Pi (~/.pi/agent)"]
  Sync <--> Agy["Antigravity (~/.gemini/config)"]
```

- **Declarative reach.** Each managed item in `enplace.toml` lists which agents and scopes (`user` or repos) receive it. Outside its entry it is off, and any item with no entry is unmanaged and left alone.
- **Two-way capture.** New skill folders and native MCP servers added inside an agent flow back into your skills repo and push to your other devices.
- **Safe boundaries.** `enplace` never touches permissions, model choices, auth tokens, or raw secret values. Broad or destructive changes print a plan and wait for `--yes`. See [Safety and platforms](docs/safety-and-platforms.md).
- **Built for agents too.** Installing `enplace` adds the bundled `managing-enplace-config` skill (`skills/managing-enplace-config/`) to your library so your coding agents update config through the CLI instead of hand-editing dotfiles.

## Quick start

Node 20 or later is required. Create an empty git repo or use an existing skills repo, install the CLI, and connect this device:

```sh
npm i -g enplace
enplace install <repo-url>
```

If this machine already has skills or MCP servers configured, preview a generated `enplace.toml` and write it once it looks right:

```sh
enplace import
enplace import --yes
```

Review `enplace.toml`, commit and push it in your skills repo, and run `enplace sync`. Then check your setup or open the browser dashboard:

```sh
enplace status
enplace ui
```

`install` starts no background services by default. To enable automatic syncing or a hosted dashboard, opt in with `--timer`, `--watch`, `--git-hooks`, or `--serve`, and remove any trigger later with its `--no-*` flag. See [Getting started](docs/getting-started.md) for trigger options, pinned agent homes (`[homes]`), and local builds. See [Sync and triggers](docs/sync-and-triggers.md) for how the sync pipeline runs.

## Policy at a glance

Each entry in `enplace.toml` crosses `agents` with `repos` (scopes), or lists multiple rectangles under `on`. Omitting a dimension means all agents or all scopes, including `"user"`:

```toml
[groups]
acme = ["github.com/acme/*"]

[skills]
pr              = {}
grill-with-docs = { agents = ["claude", "pi"] }
webapp-testing  = { agents = { except = ["claude"] }, repos = { except = ["github.com/acme/api"] } }

[mcp.context7]
command = "npx"
args    = ["-y", "@upstash/context7-mcp"]
env     = ["CONTEXT7_API_KEY"]
agents  = ["pi"]
repos   = ["acme"]
```

That policy resolves to this matrix:

| Item | Scope | Claude | Codex | Pi | Antigravity |
|---|---|---|---|---|---|
| `skill:pr` | `user`, `acme/web`, `acme/api` | on | on | on | on |
| `skill:grill-with-docs` | `user`, `acme/web`, `acme/api` | on | off | on | off |
| `skill:webapp-testing` | `user`, `acme/web` | off | on | on | on |
| `skill:webapp-testing` | `acme/api` | off | off | off | off |
| `mcp:context7` | `acme/web`, `acme/api` | off | off | on | off |
| `mcp:context7` | `user` | off | off | off | off |

See [Policy reference](docs/policy.md) for globs, multi-rectangle `on` rules, retired skills, and parser validation rules.

## Everyday workflow

Policy commands target items by prefix (`skill:<name>`, `mcp:<name>`, `hook:<name>`, `plugin:<name>`, `source:<alias>`) with repeatable `--agent` and `--repo` flags:

```sh
# Widen, narrow, exclude, or stop managing an item
enplace give skill:grill-with-docs --agent codex
enplace only mcp:context7 --agent pi --repo acme
enplace deny skill:webapp-testing --repo github.com/acme/api
enplace revoke skill:old-notes

# Inspect and sync
enplace explain skill:webapp-testing --repo github.com/acme/api
enplace matrix --repo github.com/acme/web
enplace status
enplace sync

# Add skills, pin upstream repos, or open the dashboard
enplace new release-notes
enplace source add community https://github.com/example/skills
enplace ui
```

Every command except `serve`, `ui`, and `watch` accepts `--dry-run`, `--json`, and `--yes`, and prints five fixed sections so you see the exact policy edit and effect:

```text
$ enplace give skill:sql-review --agent pi --repo web
Changed: Gave skill:sql-review to Pi in web.
  before: (no entry)
  after:  sql-review = { agents = ["pi"], repos = ["github.com/acme/web"] }
Effect: skill:sql-review | Pi x repo:github.com/acme/web | config | absent -> enabled.
Unchanged: Antigravity, Claude and Codex. None is a target of this edit.
Needs you: Nothing.
Next: Nothing.
```

See [CLI reference](docs/cli.md) for every command, flag, plan rule, exit code, and `--json` field.

## Going further

Add optional features as you need them:

- **MCP servers and secrets.** Define local commands or remote OAuth servers once, render each agent's format, store secret values in your OS credential store with `enplace secret set`, and ignore servers that an agent manages on its own (such as Codex's `node_repl`). See [MCP servers](docs/mcp-servers.md).
- **Upstream sources and plugins.** Pin external skill repos in `flat` (linked skills) or `native` (agent plugin or package) mode, inspect upstream diffs, follow branches automatically, and manage Claude, Codex, and Pi plugins per repo. See [Sources and plugins](docs/sources-and-plugins.md).
- **Repo-shipped items and tracked overlays.** Choose per repo whether an agent uses the repo's copy (`--repo-copy`), your copy, or neither. When an agent requires a change in a git-tracked file, `enplace` isolates the edit with `git update-index --skip-worktree` and lets you clear it at any time with `enplace park`. A file you flagged yourself stays yours unless you hand it over with `enplace take-over`, which keeps your local edit through `enplace`'s edits and pulls. See [Repo items and tracked overlays](docs/repo-items-and-overlays.md).
- **Web dashboard.** Toggle reach per scope, inspect and update upstream sources, and check sync health across devices in one browser view, locally or through a hub device. See [The dashboard](docs/dashboard.md).
- **File, memory and instruction sync.** Sync files and folders you choose (a gitignored `.claude/plans/` in one project, or a custom agent's memory folder under home), per-project agent memory, and untracked `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md` files across devices through a separate sync repo, meeting at a shared git remote or through a hub device. See [File sync](docs/file-sync.md) and [Memory and instruction sync](docs/memory-sync.md).
- **Hub device.** Designate one machine to serve the web dashboard to your other devices over a trusted network and optionally host the central bare repo for memory sync over SSH, with an optional git mirror for backup and fallback. A hub setup fits an always-on machine well, though one is not required. See [The dashboard](docs/dashboard.md) and [Memory and instruction sync](docs/memory-sync.md).

## Documentation

| Guide | Topics |
|---|---|
| [Getting started](docs/getting-started.md) | Install, background triggers, `import`, pinned agent homes, local builds |
| [Policy reference](docs/policy.md) | `enplace.toml` format, reach expressions, groups, validation, `devices/` inventory |
| [CLI reference](docs/cli.md) | Full command table, flags, plan rules, output format, exit codes, JSON schema |
| [MCP servers](docs/mcp-servers.md) | Local commands, OAuth, `native.<agent>`, capture rules, local removal, `ignore`, secrets |
| [Hooks](docs/hooks.md) | `[hook.<name>]` entries, the script's input, per-agent files, ownership, Codex trust |
| [Sources and plugins](docs/sources-and-plugins.md) | Upstream skill repos, `flat` vs `native`, `--follow` replay, plugins, marketplaces |
| [Repo items and tracked overlays](docs/repo-items-and-overlays.md) | Subscribe, override, disable, `repo_copy`, `skip-worktree` overlays, `park` |
| [The dashboard](docs/dashboard.md) | Health, Reach, and Sources views, plan confirmation, hub serving, device tokens |
| [Sync and triggers](docs/sync-and-triggers.md) | Sync pipeline, timers, watcher, git hooks, locking, checkout discovery, settle windows |
| [File sync](docs/file-sync.md) | Files and folders you choose, under home or per project, and the credential guard |
| [Memory and instruction sync](docs/memory-sync.md) | Memory topologies, mirror fallback, conflict resolution, custom stores, instruction files |
| [Safety and platforms](docs/safety-and-platforms.md) | What `enplace` never touches, credential stores, macOS, Linux, and Windows behavior |

## License

MIT
