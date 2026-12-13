# Sources and plugins

`enplace` manages external skill repositories through `[sources.<alias>]` and native agent extensions through `[plugins]`.

## Upstream skill sources

A source is an upstream git repository cloned into a per-device cache (`~/.cache/enplace/sources/<alias>`) and pinned to a specific commit in `enplace.toml`:

```toml
[sources.matt]
repo        = "https://github.com/mattpocock/skills"
ref         = "main"                  # branch that `source diff` compares against
follow      = true                    # optional: move pin to the head of ref on every sync
pin         = "<40-character sha>"    # written by `source add`, `source update`, and follow
skills_path = "skills"                # searched recursively for folders holding SKILL.md
pick        = ["grill-with-docs"]     # optional: include only these skills
modes       = { claude = "flat", codex = "flat", pi = "flat" }
```

Running `enplace source add matt <repo> --pick grill-with-docs` writes the table pinned to the head of `ref` with no reach keys, so it reaches every agent everywhere. A source table takes the same `agents`, `repos`, and `on` keys as any other entry, and `source:<alias>` controls all of its skills together.

To omit one skill from a flat source, run `enplace deny skill:<name>` with no `--agent` or `--repo` flag, which adds it to `exclude = ["<name>"]`.

### Flat vs native delivery modes

```mermaid
flowchart LR
  Cache["Pinned source cache"]

  Cache -->|"flat mode"| Links["Symlink skill folders into agent skills dirs"]
  Cache -->|"native mode"| Market["Local marketplace (enplace-alias)"]
  Market --> Native["Agent plugin or package (Claude, Codex, Pi)"]
```

- **`flat` mode** symlinks each skill folder from the pinned tree into the agent's skills directory, just like library skills. Hooks, subagent definitions, commands, and MCP servers inside the source are not installed.
- **`native` mode** installs the source through the agent's own plugin (Claude Code, Codex) or package (Pi) mechanism from a local marketplace named `enplace-<alias>` pointing at the pinned tree, so hooks and bundled assets keep working.

Pass `--native <agent>=<id>` to record the agent's existing plugin id (for example `superpowers@claude-plugins-official`) and `--adopt` to replace that existing install; `source remove` restores the original install. Use `enplace source mode <alias>` to switch one agent later without affecting the others:

```sh
enplace source mode <alias> --mode codex=native --native codex=<id> --adopt
```

### Duplicate skill providers

When two providers give the same skill name to an agent:

- **Two sources, or a source and the library.** `enplace` links neither and lists both under `Needs you`.
- **An active plugin and an `enplace` link.** The plugin wins, `enplace` skips its link, and `Unchanged` reports `duplicate_skipped` with the `deny plugin:<name>` command that restores the link.
- **Two plugins.** `enplace` lists both under `Needs you` as `duplicate_plugins`.

### Inspecting diffs and updating pins

Sync fetches each source on every run. Without `follow = true`, the pin stays fixed so upstream pushes reach no agent until you update. `status` lists sources whose pin is behind `ref`.

- `enplace source diff <alias>` prints commits since the pin followed by per-skill patches (changes outside `skills_path` are listed without patches). Output runs through `$PAGER` on a terminal; `--json` emits the same structure.
- `enplace source update <alias>` moves the pin to the head of `ref` (or `--to <sha>` to roll back), commits, pushes, and re-renders.

### Following a branch automatically

Setting `follow = true` (via `source add --follow` or `source update <alias> --follow`) moves the pin to the head of `ref` on every sync that can fetch it, then commits and pushes the pin with the sync's other edits. With the 20-minute timer enabled, upstream pushes reach every device automatically.

- A sync that cannot fetch the upstream repo keeps the current pin.
- A pin never moves backward to an ancestor commit, so a device with a stale fetch cannot revert a newer pin. A rewritten branch (such as a force-push whose history does not contain the pin) still moves the pin.
- `status` reports a behind followed source under `Unchanged` with the pending move instead of asking for a manual update.
- `source update <alias> --no-follow` turns off following while keeping the pin. `source update <alias> --to <sha>` also turns off following so the next sync does not jump back to the head.

#### Concurrent follow replay and upgrades

Each sync commit records its automatic pin moves in `Enplace-Follow: <alias> <from> <to>` git trailers. If another device pushed first, sync replays its local commits onto the remote and applies a follow move only when the remote still follows that source from the same `<from>` pin. A rollback or `--no-follow` from another device stays intact, and a move that lost a race is dropped until the next sync recomputes it. Other source edits replay key by key (`source update` replays `pin` and `follow` together), so `source mode` on one device and `source update` on another both land.

Upgrade `enplace` on every device before enabling `follow`. An older build without `follow` support drops the key when rewriting a source table (`source mode`, `source update`, or a replayed sync), turning follow off everywhere. When a newer build pulls a commit that dropped `follow` alongside other source changes, it reports `source_follow_dropped` under `Needs you`; upgrade the older device, then run `source update <alias> --follow`.

### Turning a source on or off

`enplace source off <alias>` sets the source's reach to `agents = []`. `enplace source on <alias>` clears its reach keys so it reaches every agent everywhere again. Both edits travel through git and appear in `enplace log`. Turning a source off inside an agent is captured as an edit to the source's entry.

## Plugins

Claude plugins, Codex plugins, and Pi packages are addressed as `plugin:<name>` without the marketplace suffix. `give`, `deny`, `only`, and `revoke` accept `--agent` and `--repo` just like any other item:

```sh
enplace deny plugin:superpowers --agent codex --repo payments-api
```

- A plugin with no entry is left as the agent has it and shows as `observed`.
- A plugin with an entry is on where the entry reaches and off everywhere else. Calling `deny` on an unmanaged plugin starts from every agent everywhere, turning it off only at the denied target.
- Per-repo reach writes to `.claude/settings.local.json` for Claude, `.codex/config.toml` for Codex, and `.pi/settings.json` for Pi. When the repo tracks that file, `enplace` edits it under `skip-worktree` (see [Repo items and tracked overlays](repo-items-and-overlays.md)) and disables a repo-defined plugin or package in place.
- Pi per-repo entries can only turn a package off.
- Codex and Pi load project config only for trusted projects. Until a project is trusted, `enplace` reports `codex_untrusted` or `pi_untrusted` and leaves the plugin untouched.

### Disambiguation and native sources

- Use `plugin:<name>@<marketplace>` only when two marketplaces provide the same plugin name to one agent (otherwise `enplace` refuses the short name with `ambiguous_plugin`).
- A plugin installed by a native-mode source belongs to that source. Edit it through `source:<alias>` (including `deny source:<alias> --agent <a> --repo <r>` for agents with a per-repo switch); `plugin:<name>` refuses it.
- Individual `skill:<plugin>:<skill>` items are read-only; deny the parent plugin instead.
- A plugin's copy of a skill takes precedence over an `enplace` link (`duplicate_skipped`).

### Device inventory and legacy `[external]`

Each device's sync records observed plugins, packages, provided skills and MCP servers, connectors, and team-committed skills in `devices/<device>.toml`. A policy entry can name a plugin installed only on another device; each device renders only what it has installed.

When a repo's `.mcp.json` is marked `skip-worktree` and you edit it locally, the record splits it in two. `repo-mcp:<repo>` lists the servers the repo commits, and `local-mcp:<repo>` lists the servers your local edit adds or changes, with you as the owner. Servers `enplace` wrote into the file count as neither.

The legacy `[external]` table in `enplace.toml` is retired. The first sync on a current build removes it (reported once as `external_moved`) without copying its entries, and each device repopulates `devices/<device>.toml` from its own observations.
