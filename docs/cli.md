# CLI reference

Every command except `serve`, `ui`, and `watch` accepts `--dry-run`, `--json`, and `--yes`.

## Reach and policy edits

| Command | What it does |
|---|---|
| `give <item>` | Widen an item's entry to the named agents and scopes. Pass `--repo-copy` to use a repo's own copy where the repo ships the item. |
| `only <item>` | Narrow an item's entry to only the named agents and scopes. |
| `deny <item>` | Take the named agents and scopes out of an item's entry. |
| `revoke <item>` | Remove an item's entry so it becomes unmanaged. For an MCP server or source, this deletes its definition. |
| `fmt` | Sort tables and entries in `enplace.toml`, and drop empty rectangles and duplicate list members. |
| `group add\|edit\|remove <name>` | Add, replace (`--repos <list>`), or remove a named repo group. `remove` works once no entry references the group. |

### Target flags and edit preservation

`give`, `only`, and `deny` take repeatable `--agent <id>` and `--repo <repo>` flags. Omitting a flag means every agent or every scope.

`--repo` accepts any of:
- A `[groups]` name
- `user`
- A local folder name
- A checkout path (absolute, or starting with `./`, `../`, or `~`)
- A remote URL

`enplace` writes either a group name or the canonical repo identity into `enplace.toml`. Each edit makes the smallest change that produces the requested reach and prints the entry before and after:

```text
$ enplace deny skill:webapp-testing --repo api
Changed: Denied skill:webapp-testing for api.
  before: webapp-testing = { agents = { except = ["claude"] } }
  after:  webapp-testing = { agents = { except = ["claude"] }, repos = { except = ["github.com/me/api"] } }
```

Edits preserve the entry's existing form. A list such as `["codex", "pi"]` is never rewritten into `{ except = ["claude"] }`. When one rectangle cannot represent the new reach, `enplace` adds a rectangle under `on` and reports it. Calling `deny` on a plugin with no entry starts from every agent everywhere so the plugin stays on outside the denied target.

`sync` accepts any valid policy regardless of formatting. `status` reports when `fmt` would change the file.

## Skills

| Command | What it does |
|---|---|
| `new <skill>` | Create a skill folder in the library (`--agent`, `--repo`). |
| `adopt <path>` | Adopt an existing skill folder into the library. |
| `retire <skill>` | Mark a skill retired and remove its managed links. |
| `export-patch <skill>` | Print the patch that brings a repo's exported copy up to the library copy (`--repo <name>`). |

## MCP servers and credentials

| Command | What it does |
|---|---|
| `mcp set <name> -- <command> [args...]` | Create or update a local command server. Takes `--env <name>` (repeat), `--sensitive` or `--no-sensitive`, and for a new server `--agent` and `--repo`. |
| `mcp set <name> --url <url>` | Create or update a remote server. Takes `--oauth`, `--client-id <id>`, `--callback-port <n>`, `--scope <scope>` (repeat), and `--client-secret <name>`. |
| `ignore <item> --agent <id>` | Add an MCP server to an agent's ignore list so capture skips it and render releases ownership. |
| `unignore <item> --agent <id>` | Remove an MCP server from an agent's ignore list. |
| `login <server>` | Sign an MCP server in for each agent that has it (`--agent <id>`, `--no-browser`). |
| `restore <server>` | Bring back an MCP server that was removed inside an agent on this device (`--agent <id>`). |
| `secret set <name>` | Store a credential named in `enplace.toml` into this device's credential store from stdin or a hidden prompt. |

### `mcp set`

`mcp set` writes a server's `[mcp.<name>]` table. Everything after a bare `--` is the server's command and arguments, so put `--yes`, `--json`, and `--dry-run` before it:

```text
$ enplace mcp set context7 --agent pi --repo web --env CONTEXT7_API_KEY -- npx -y @upstash/context7-mcp
Changed: Defined mcp:context7 and gave it to Pi in web.
  before: (no entry)
  after:  [mcp.context7]
          command = "npx"
          args = ["-y", "@upstash/context7-mcp"]
          env = ["CONTEXT7_API_KEY"]
          agents = ["pi"]
          repos = ["github.com/acme/web"]
```

- **New server.** `--agent` and `--repo` set its reach the way `give` would. With neither, the server reaches every agent and scope, which is a plan that needs `--yes`. A `--sensitive` server needs named repos.
- **Existing server.** Only the fields you name change. Its reach, `native.<agent>` tables, `skills`, and `repo_copy` stay as written. `--agent` and `--repo` are refused; use `give`, `only`, or `deny`. A command replaces the command and its arguments, `--env` and `--scope` replace the whole list, and giving a command to a url server (or `--url` to a command server) removes the other form's fields.
- **Credentials.** The edited policy goes through the same check as a hand edit, so a value in an argument or the URL is refused. `--env` and `--client-secret` take names only; store the value with `secret set`.
- Any OAuth option implies an `oauth` table, and `--oauth` alone writes `oauth = {}`.

`native.<agent>` tables and `skills` are still edited by hand.

## Sources

| Command | What it does |
|---|---|
| `source add <alias> <repo>` | Pin an upstream repo as a source (`--ref`, `--path`, `--mode`, `--native`, `--pick`, `--adopt`, `--follow`). |
| `source remove <alias>` | Drop a source and its entry. |
| `source on\|off <alias>` | Turn a source on or off for every agent. |
| `source mode <alias>` | Change delivery modes (`--mode <agent=mode>`, `--native <agent=id>`, `--adopt`). |
| `source update <alias>` | Move the pin to the branch head, or `--to <sha>`. `--follow` updates on every sync; `--no-follow` stops following. |
| `source diff <alias>` | Show upstream commits since the pin and per-skill patches (runs through `$PAGER` on a terminal). |

## Inspection, sync, and device setup

| Command | What it does |
|---|---|
| `sync [--here]` | Pull, adopt, capture, render, and push. `--here` limits sync to the current repo. |
| `status` | Check rendered config against the policy. |
| `park [<file>...]` | Remove `enplace` edits from tracked files in this worktree, named files, or every overlay (`--all`). `--undo` lets them return on the next sync. |
| `explain <item>` | Explain why an item resolves the way it does (`--agent`, `--repo`). |
| `matrix` | Show every item by agent and scope (`--agent` or `--repo`). |
| `log [--since <date>]` | Show recent events from the local journal. |
| `import [--yes] [--force]` | Preview a first policy from this machine's current state; pass `--yes` to write `enplace.toml` (`--force` replaces an existing one). |
| `install <repo-url>` | Set up this device from your skills repo (alias `install-device`). Takes `--timer`, `--watch`, `--git-hooks`, `--serve`, and their `--no-*` counterparts. |
| `uninstall` | Remove everything `enplace` set up on this device: background triggers, git hooks, tracked-file overlays, and state. Always prints a plan and waits for `--yes`. It keeps the rendered links, MCP entries, settings, and plugins, with their ownership records and device config, until a later `--purge`, which also removes the device config. |
| `serve` | Serve the web dashboard (`--host <addr>`, `--port <n>`). |
| `ui` | Open the dashboard in a browser (`--print`, `--port <n>`). |
| `watch` | Watch agent config and skill folders and sync on change. |

## Memory and instruction files

| Command | What it does |
|---|---|
| `memory install <repo-url>` | Clone the memory repo, register this device in `memory.toml`, configure the hub if applicable, run a first sync, and restart the watcher when `--watch` is on. |
| `memory sync` | Run one memory sync pass. |
| `memory status` | Show stores, held memory, unresolved folders, and conflict copies (exits 1 when any need attention). |
| `memory check-store <id>` | Verify how a store spec resolves folders without writing (`--config <path>` checks a `memory.toml` before install). |
| `memory instructions list\|add\|remove` | List, register (`--user-dir`, `--user-file`, `--project-file`, `--disabled`), or remove custom instruction file specs. |
| `files add\|remove\|list` | Sync a file or folder you choose, list synced paths, or stop syncing one. A path inside a git checkout syncs for that project only; any other path under home syncs on every device. See [File sync](file-sync.md). |
| `files install\|sync\|status\|check-store\|conflicts\|rm` | The same commands as under `memory`. |
| `memory conflicts list\|show\|resolve` | List conflict copies, diff one against its live file, or settle one (`--keep live`, `--keep copy`, or `--from <file>` with `-` for stdin). |
| `memory deleted` | List files deleted on every device in the last 30 days (`--all` for every one). |
| `memory restore <path>` | Bring a deleted file, or every deleted file under a folder, back on every device. |
| `memory rm <path>` | Delete a synced memory file or project folder everywhere. |

## Plans and confirmation

A command prints a plan and exits with code 2 instead of writing when a change:

- Touches more than one repo
- Removes an item from every agent
- Involves a `sensitive` MCP server
- Releases an ignored server entry or deletes its policy table
- Replaces an existing stored credential with a different value
- Removes everything `enplace` set up on this device (`uninstall`, every time)
- Deletes a memory project folder
- Turns off, changes mode on, or enables `--follow` for a source

Rerun the exact command with `--yes` to apply the plan.

## Output format and exit codes

Every standard command prints five sections in fixed order:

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

| Exit code | Meaning |
|---|---|
| `0` | Done |
| `1` | Done, but `Needs you` lists items requiring action |
| `2` | Refused, usage error, plan waiting for `--yes`, or sync skipped because another sync holds the lock (prints `Sync skipped.`) |
| `3` | Conflict between `enplace.toml` and an agent's config file |

Background git hooks, the watcher, and the timer always exit `0`.

### JSON output

Passing `--json` outputs one JSON object with these top-level keys: `status` (`applied`, `planned`, `no_change`, `refused`, or `conflict`), `changed`, `effect`, `unchanged`, `needs_you`, `next`, `commit`, and `pushed`. A skipped sync sets `status` to `"refused"` and adds a `skipped` object with `reason_code`, `reason`, and the lock holder's `pid`.
