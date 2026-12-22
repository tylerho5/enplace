# Repo items and tracked overlays

Repositories can ship their own skills (`.agents/skills`, `.claude/skills`) and MCP servers (`.mcp.json`, `.codex/config.toml`, `.pi/mcp-adapter.json`). `enplace` lets you choose how your personal config interacts with those repo-shipped items, and uses `git update-index --skip-worktree` whenever a per-repo setting must be written to a git-tracked file.

## Choosing between your copy and a repo's copy

For any item a repo ships, choose one of three states per agent and repo:

| Choice | Result | Command |
|---|---|---|
| **subscribe** | The agent uses the repo's copy | No entry needed for unmanaged items; `enplace give <item> --repo <r> [--agent <a>] --repo-copy` for managed items |
| **override** | The agent uses your copy and the repo's copy is hidden | `enplace give <item> --repo <r> [--agent <a>]` |
| **disable** | The item is off for that agent in that repo | `enplace deny <item> --repo <r> [--agent <a>]` |

An item with no entry, or a retired skill, stays as the repo ships it.

Passing `--repo-copy` writes the target into the entry's `repo_copy` key, which accepts the same `agents`, `repos`, and `on` forms as reach. `give` and `deny` remove the target from `repo_copy`, `only` narrows it, and `revoke` drops it with the entry. `repo_copy` applies only in repos that ship the item; elsewhere the main reach applies.

```toml
[skills]
pr              = { repo_copy = { agents = ["pi"], repos = ["github.com/acme/app"] } }
executing-plans = { agents = { except = ["codex"] } }
```

### Items that only repos ship

A skill or server that only repos ship can still have a policy entry. It stays on inside the entry's reach and off outside it, and `enplace` never creates a personal copy.

- Repo-only skills are recognized from the team-committed skills recorded in `devices/<device>.toml`.
- Repo-only servers are declared as an `[mcp.<name>]` table with no `command` or `url`.
- `repo_copy` is rejected on plugins, sources, retired skills, and repo-only items (`repo_copy_not_applicable`).
- When no checkout on a device ships a repo-only skill any more, sync keeps its record in `devices/<device>.toml` so `enplace.toml` continues to parse, and reports a `Needs you` item to run `enplace revoke skill:<name>`.

### How each agent enforces the choice

| Item | Agent | Override | Disable |
|---|---|---|---|
| Skill | Pi | `"!<name>"` in `.pi/settings.json` `skills` | Same |
| Skill | Codex | `[[skills.config]]` with the repo copy's path and `enabled = false` in `~/.codex/config.toml` | Same |
| Skill | Claude | Both copies load | `skillOverrides` `"off"` in `.claude/settings.local.json` (turns every copy off) |
| Server | Claude | Local-scope entry in `~/.claude.json` | `disabledMcpjsonServers` in `.claude/settings.local.json` |
| Server | Codex, Pi | Repo definition replaced in place | `enabled = false` (Codex) or `"disabled": true` (Pi) on the repo definition |

For subscribe, Pi and Codex receive no user link in that repo. Because Claude loads a same-named skill from both user and project scope and `skillOverrides` keys by name, a Claude subscribe where the two copies differ is reported as `cannot_enforce`. Pi applies the same override even when a repo copy matches yours byte for byte, so only your copy loads. Tracked Pi settings files require a trusted checkout and must pass the tracked-file checks below. Plugins support subscribe and disable only.

Some placements cannot follow an entry everywhere. Sync lists these under `Unchanged` as `reach_gap`. They describe where the agent runs, so they do not make the run unclean and do not refuse a `give`, `deny` or `only`:

- An agent with no per-repo skill switch (Pi, Codex, Antigravity) gets a skill linked only into the discovered repos that turn it on when its entry excludes some repo. Outside git and in repos outside `search_roots` it does not load the skill.
- Per-repo off switches (Claude's for skills, Pi's and Codex's for servers) are written only in discovered repos, so a "user scope only" item still loads in a repo outside `search_roots`.
- An entry that names a repo takes effect in that repo only where a checkout of it is under `search_roots`. A clone outside them gets what a repo no entry names gets.
- `sync --here` moves no user-scope link and changes no user-scope server config, so a skill or server an entry now excludes stays in that repo until a full sync.
- Antigravity cannot turn off a repo's own skill copy, and has no per-repo server file, so it does not get a server an entry turns on only in some repos.

When a repo commits a Claude `skillOverrides` `"off"` for a skill an entry turns on there, `enplace` writes `"on"` in `.claude/settings.local.json`, which Claude reads after the repo's `.claude/settings.json`. If the `"off"` is in a tracked `.claude/settings.local.json` that `enplace` did not write, it reports `tracked_settings` and leaves the value.

## Tracked files `enplace` edits

When a per-repo choice can only live in a file the repo tracks (such as `.pi/settings.json`, `.codex/config.toml`, or a tracked project MCP file), `enplace` writes the edit in place and sets `git update-index --skip-worktree` on that file in that worktree. `git status` stays clean and the edit cannot be committed by accident.

```mermaid
stateDiagram-v2
  [*] --> Clean: Tracked project file
  Clean --> Overlay: sync applies edit with skip-worktree
  Overlay --> Parked: upstream changed file or enplace park
  Parked --> Overlay: pull, merge, HEAD move, or park --undo
  Overlay --> Clean: policy no longer needs edit or folder untrusted
```

`status` lists active overlays under `Unchanged` (`tracked_overlay`), and `enplace log` records every time an overlay is set, parked, or released.

### Safety refusals

`enplace` refuses to touch a tracked file and reports the reason under `Needs you` when any of these conditions holds:

| Reason code | Cause |
|---|---|
| `tracked_file_dirty` | The file already has uncommitted local changes |
| `sparse_checkout` | The worktree uses git sparse checkout |
| `skip_worktree_foreign` | The file is marked `skip-worktree`, `enplace` has no record of setting the flag, and neither the file's content nor `enplace log` shows the edit is `enplace`'s. Run `enplace take-over <file>` to let `enplace` edit it anyway |
| `overlay_hand_edited` | You edited the file after `enplace` applied its overlay, or while a sync was writing it |

`enplace` never overwrites your own edits.

If `enplace` loses its record of a file it flagged, the next sync recovers it. A file that holds exactly the edit `enplace` would make gets a plain record again. When `enplace log` shows `enplace` last set or managed the flag, `sync` takes the file over instead, says so once, and keeps every difference from the committed version as yours, so you remove by hand any entry you no longer want.

### Unblocking `git pull`, `checkout`, `rebase`, or `reset`

Git refuses operations that would modify a `skip-worktree` file with `"Your local changes to the following files would be overwritten"` even though `git status` looks clean. When a fetch detects upstream changes to a flagged file, the next sync parks it automatically (restoring the repo's copy and clearing the flag) and `status` reports `overlay_blocks_pull` until then.

To unblock a git command immediately:

```sh
enplace sync --here    # or: enplace park
git pull
```

- A file parked because upstream changed it gets its overlay back on the first sync after you pull or merge that change.
- A file parked manually with `enplace park` gets its overlay back on the first sync after `HEAD` moves.
- `enplace park --undo` re-enables either one immediately.
- The `post-merge` git hook reapplies overlays right after a merge pull. `git pull --rebase` does not invoke `post-merge`, so overlays return on the next sync.
- `enplace park` preserves hand edits to a flagged file so git shows your changes.
- Before checking out a branch that modifies a flagged file, run `enplace park` first.
- List every `skip-worktree` file in a worktree with `git ls-files -v | grep '^S'`.
- Before removing `enplace` by hand, run `enplace park --all`. `enplace uninstall` parks every overlay itself.

### Files you marked `skip-worktree`

`enplace` leaves a tracked file alone when you set its `skip-worktree` flag yourself. To let `enplace` edit that file and keep your local edit, run:

```sh
enplace take-over .mcp.json          # JSON or TOML files
enplace take-over --undo .mcp.json   # hand it back
```

`take-over` splits the file into what the repo commits and what your local edit changes. In JSON that is each differing value; an array is one value, except a list `enplace` writes into (such as Pi's `skills`), which goes entry by entry. In TOML it is each `[table]`, and each top-level key is its own chunk. The entries `enplace` writes, as it records them, never count as yours. From then on:

- `enplace` writes its own entries in the file. A later hand edit counts as yours, never as `overlay_hand_edited`. Lines inside the `enplace` region of a Codex `config.toml` are `enplace`'s.
- When upstream changes the file, the next sync puts the repo's version back and clears the flag so `git pull` works. After the pull it applies your edits to the new version, sets the flag again, and lets render add `enplace`'s entries.
- When the repo changed a value your edit also changed, the repo's value stays and sync reports `local_edit_conflict` with the path. Your other edits still apply.
- `enplace park` takes only `enplace`'s entries out. Your edit and the flag stay.
- `take-over --undo` and `enplace uninstall` leave the repo's version with your edits on it, still flagged, and drop the record.
- `take-over` refuses a file that git does not track, one not marked `skip-worktree`, one `enplace` flagged itself, and a TOML file that uses `[[array tables]]`.

`status` lists a taken-over file under `tracked_overlay` along with how many local edits it keeps.

### Automatic release

Sync automatically restores the repo's copy, clears `skip-worktree`, and reports `overlay_released` when no policy agent reads the file any more or when every agent reading it stops trusting the folder. Once you trust the folder again, the next sync reapplies the overlay.

If a checkout leaves `search_roots` and no session has run inside it, sync stops touching it and both `sync` and `status` report `overlay_outside_roots` along with the `enplace park` command that removes the edit.
