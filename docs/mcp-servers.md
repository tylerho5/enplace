# MCP servers

Each MCP server is defined in its own `[mcp.<name>]` table in `enplace.toml`, which `enplace mcp set` writes. A server is either a local command (`command`, `args`, `env`) or a remote HTTP endpoint (`url`, optional `oauth`).

## Defining a server

`enplace mcp set` creates or updates a server's definition. Everything after `--` is the command and its arguments.

Local command server:

```sh
enplace mcp set context7 --agent pi --repo side-project --env CONTEXT7_API_KEY -- npx -y @upstash/context7-mcp
```

This writes:

```toml
[mcp.context7]
command = "npx"
args    = ["-y", "@upstash/context7-mcp"]
env     = ["CONTEXT7_API_KEY"]
agents  = ["pi"]
repos   = ["github.com/friend/side-project"]
```

Remote server with OAuth:

```sh
enplace mcp set slack --url https://mcp.slack.com/mcp --client-id 1601185624273.8899143856786 --callback-port 3118 --scope search:read --client-secret SLACK_CLIENT_SECRET
enplace mcp set notion --url https://mcp.notion.com/mcp --oauth
```

These write:

```toml
[mcp.slack]
url   = "https://mcp.slack.com/mcp"
oauth = { client_id = "1601185624273.8899143856786", callback_port = 3118, scopes = ["search:read"], client_secret = "SLACK_CLIENT_SECRET" }

[mcp.notion]
url   = "https://mcp.notion.com/mcp"
oauth = {}   # uses OAuth with no pre-registered client
```

Every field in `oauth` is optional, and any `--oauth` option writes the `oauth` table. Both `env` entries and `oauth.client_secret` hold credential names, never literal values. A command argument or URL that carries a credential is refused, as it is in a hand edit.

On a new server, `--agent` and `--repo` set its reach as `give` does. With neither, the server reaches every agent and scope, and the command prints a plan that needs `--yes`. A `--sensitive` server needs `--repo`.

On an existing server, only the fields you name change. Its reach, `native.<agent>` tables, `skills`, and `repo_copy` stay as written, and `--agent` and `--repo` are refused: use `give`, `only`, or `deny`. Giving a command to a url server, or `--url` to a command server, removes the other form's fields. `--env` and `--scope` replace the whole list.

You can still write the table by hand. `enplace mcp set` does not write `native.<agent>` tables or `skills`, so add those by hand.

## OAuth rendering per agent

Access tokens stay in each agent's own store. `enplace` renders each agent's OAuth format from the single `oauth` table:

| Agent | Native entry |
|---|---|
| Claude Code | `"oauth": { "clientId", "callbackPort", "scopes": "a b" }`. The client secret passes through `claude mcp add-json --client-secret` and never appears in `~/.claude.json`. `oauth = {}` writes no `oauth` key. |
| Pi | `"auth": "oauth"` and `"oauth": { "clientId", "clientSecret", "redirectUri": "http://localhost:<port>/callback", "scope": "a b" }`. |
| Antigravity | `"oauth": { "clientId", "clientSecret" }`. Antigravity has no setting for callback port or scopes. It picks its own loopback callback port, so a provider that accepts only a registered redirect URI, such as Slack or Asana, refuses its sign-in. |
| Codex | `scopes = [...]` and `oauth = { client_id, client_secret, callback_port, callback_url = "http://localhost:<port>/callback" }` on the server table. |

Antigravity, Codex, and Pi read client secrets only from their own config files (and Codex re-reads the secret on every token refresh), so `enplace` writes the value into those files and sets mode `0600` on macOS and Linux.

### Codex OAuth callbacks and `enplace login`

Codex ignores per-server `callback_url` and sends `127.0.0.1` as the redirect host, which fails against OAuth providers registered for `localhost`. Run `enplace login <server>` to sign a server in for every agent that has it; `enplace` passes Codex the `localhost` callback during login. Codex appends a fixed path after `/callback`, so providers that require an exact redirect match (such as Asana) must register that full URL as well.

Pass `--agent <id>` to limit `login` to one agent, or `--no-browser` to print the sign-in URL instead of launching a browser.

Logins survive `enplace` rewrites because each agent keys stored credentials by server name and URL. Only renaming a server or changing its URL signs an agent out.

## Agent-specific settings (`native.<agent>`)

Keys supported by only one agent live in `[mcp.<name>.native.<agent>]` and are merged only into that agent's entry:

```toml
[mcp.notion.native.pi]
directTools  = "search"
includeTools = ["notion-search", "notion-fetch"]
excludeTools = ["notion-query-data-sources"]
```

When capture reads an unfamiliar native key, it places that key in `native.<agent>`. A `native.<agent>` table cannot set `command`, `args`, `url`, `env`, `oauth`, `type`, `auth`, or `scopes`. Keys carrying credentials (such as an `Authorization` header, token, or client secret) are rejected there just like everywhere else in `enplace.toml`.

## Capture and removal rules

When you add an MCP server inside one agent and run `enplace sync`, capture adds `[mcp.<name>]` to `enplace.toml` and moves literal secrets into this device's credential store.

- Capture skips servers whose command is an absolute path outside your home folder, starts with `./` or `../`, or requires a native `cwd`. Those depend on one machine or agent. Define one with `enplace mcp set` if you want it in the policy on every device.
- A server switched off inside an agent (`enabled = false` in Codex, `"disabled": true` in Pi) is captured with reach limited to that agent only.
- An unowned server entry in an untracked user or project config of a discovered checkout is removed when the policy turns that server off for every agent reading that file. A Codex table outside the `enplace` region is removed with its subtables, as is an adopted table that no entry gives any more.
- `enplace` never removes an off stub (`"disabled": true` or Codex `enabled = false`), a tracked file, an entry it cannot parse as a definition, or an entry holding a literal credential. The last two are reported under `Needs you`.
- Nothing is removed during a sync whose capture step did not run.

## Local removals and `restore`

Removing a server inside an agent keeps it off on that device and for that agent only. `enplace` reports `removed_locally` once under `Needs you` and changes neither `enplace.toml` nor any other device.

- Run `enplace restore <server> [--agent <id>]` (or add the server back in the agent) to restore it.
- A later policy edit that turns the server off for that agent clears the local removal record.
- To turn a server off across every device, run `enplace deny mcp:<name>`.

## Per-repo limits

Claude Code has no per-repo switch for a user-scope server. When a policy entry excludes a server in a specific repo, `enplace` keeps Claude's user entry (so undiscovered repos retain access) and reports `cannot_enforce` for that repo. Codex and Pi turn the server off in that repo.

For a server defined in a repo's own `.mcp.json`, Claude disables it through `disabledMcpjsonServers` in `.claude/settings.local.json`. For a tracked Codex or Pi project config, `enplace` disables (`enabled = false` or `"disabled": true`) or replaces the server in place under `skip-worktree`, then restores the repo's version when the policy no longer requires the override. See [Repo items and tracked overlays](repo-items-and-overlays.md).

## Ignoring servers an agent manages itself

Servers that a coding agent writes and maintains in its own config (such as Codex's `node_repl` or `computer-use`) belong on that agent's ignore list:

```sh
enplace ignore mcp:node_repl --agent codex
enplace unignore mcp:node_repl --agent codex
```

This writes to `[agents.<id>.mcp]` in `enplace.toml`:

```toml
[agents.codex.mcp]
ignore = ["node_repl", "computer-use"]
```

Capture skips ignored servers for that agent, and render neither writes nor removes them there. If an earlier capture already pulled the server into `enplace.toml`, each device releases ownership of that agent's entry on its next sync and leaves the entry intact (moving a Codex copy outside the `enplace` region). If no other agent sees the server in any repo, `ignore` also deletes `[mcp.<name>]`. Because releasing an entry or removing policy alters ownership, `ignore` prints a plan and requires `--yes`.

## Secrets and `secret set`

`enplace.toml` stores credential names only, never values. Because policy syncs through git and credential stores stay local, each device running a server needs its credentials stored once:

```sh
printf '%s' "$TOKEN" | enplace secret set WEATHER_TOKEN
```

On an interactive terminal, `enplace secret set <name>` prompts with echo disabled. Secret values never appear on a command line. `enplace` reads from stdin and writes over stdin to the macOS keychain, Linux Secret Service, or Windows Credential Manager. When no OS store is available, it writes `~/.config/enplace/secrets.toml` with mode `0600` and reports that it did so.

- `secret set` accepts only names listed under `env` or `oauth.client_secret` in some `[mcp.<name>]` table.
- A literal secret discovered during capture is moved into the credential store automatically. Captured client secrets are named `<SERVER>_CLIENT_SECRET` unless the policy already specifies a name.
- Overwriting a different stored value prints a plan and requires `--yes`. Output never prints secret values.
- Run `enplace sync` after storing a secret so every agent that uses it receives the updated config.
- Over SSH the macOS keychain stays locked, so a stored secret cannot be read there. `status` and `sync` then leave each agent's existing entry as it is. They report `credential_unreadable` only when an agent lacks the entry or its entry no longer matches the policy; a secret value that changed in the keychain is picked up by the next sync that can read it. `secret set` refuses to store a name the locked keychain holds, because the fallback file it would write is never read where the keychain is unlocked. Sync from a desktop session, or run `security unlock-keychain` first.
- On macOS and Windows, a name held both in the OS store and in `secrets.toml` is reported as `secret_in_two_stores`. The check asks the OS store only whether the name exists and never reads its value; Linux's Secret Service has no such lookup, so Linux is not checked. When `secret set` stores a name in the OS store, it removes that name from `secrets.toml`. A session that cannot reach the OS store, such as one over SSH, reads the file copy, so agents can get a different value depending on where sync runs. Delete the name from `secrets.toml`.
