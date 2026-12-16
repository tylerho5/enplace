# Connecting a custom memory store

Syncing another agent's memory requires a `[stores.<id>]` spec in `memory.toml` at the memory repo root, written by hand.

## Gather layout facts first

Before writing the spec, inspect the agent's local files to learn:

1. Where the agent writes memory folders.
2. How each folder name derives from a project path (compare several folders).
3. Where session files record the working directory.

## Spec fields

- `root`: base folder where the store's project folders live.
- `folders`: glob under `root` selecting one project's memory folder (`*`, `*/memory`).
- `project`: strategy that maps a memory folder back to a project path:
  - `jsonl-field`: reads `field` from `files` (`line = "first"` or `"any"`; requires one JSON object per line, so pretty-printed JSON fails). Add `match = "folder"` when transcripts are stored per working directory while memory is stored per project root.
  - `file`: reads a project path from a file inside the folder.
  - `command`: runs `run = [...]` and reads stdout. Every device runs commands (Windows included), so use `["node", "-e", "..."]`, never shell pipelines.
- `folder_for`: maps a project root to a new memory folder, using `template` plus a `slug` rule (regex `replace` pairs, `prefix`, `suffix`), or `strategy = "command"`.
- When `project` finds no project for a folder, the folder is matched against the checkouts the device knows: a checkout or worktree whose `folder_for` result is the folder owns it. Two checkouts with the same result leave the folder unresolved.
- `index` (default `MEMORY.md`), `exclude` (files that never sync), `enabled`.
- Escape hatch: if no declarative strategy fits, set `adapter = "adapters/<id>.mjs"` exporting `projectOf(folder)` and `folderFor(projectRoot)`.

### Placeholders

| Placeholder | Allowed in |
|---|---|
| `~`, `{home}`, `{env:NAME\|fallback}` | Anywhere |
| `{root}` | `project`, `folder_for` |
| `{folder}` (full path), `{name}` (last segment) | `project` |
| `{slug}` | `folder_for` template |
| `{project}` | `folder_for` command |

### Example

```toml
[stores.pi]
root       = "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"
folders    = "*"
project    = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\]", ""], ["[/\\\\:]", "-"]], prefix = "--", suffix = "--" } }
exclude    = [".consolidate-lock", "dreams.jsonl"]
```

## Validate and enable

1. Add `[stores.<id>]` without `enabled = true`.
2. Run `enplace memory check-store <id>` (pass `--config <path-to-memory.toml>` before `memory install`) and refine the spec until it exits `0`.
3. Add `enabled = true`.

### Troubleshooting

- `memory_roundtrip_mismatch`: `folder_for` applied to the resolved project path did not return the original folder. This usually happens in a store keyed by working directory when a folder was created inside a subdirectory. Delete or exclude those folders, or key the store by project root.
- Unresolved folders that hold at least one file appear in `enplace memory status` after 10 minutes. Delete them or add a glob to `[exclude].folders` in `memory.toml`.
