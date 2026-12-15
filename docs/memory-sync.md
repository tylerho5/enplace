# Memory and instruction sync

`enplace` syncs per-project agent memory and untracked instruction files across devices using a local clone (`memory_repo` in `~/.config/enplace/device.toml`) that meets either at a shared git remote or at a hub device hosting the central bare repo over SSH. Claude Code memory and standard instruction files work out of the box.

Memory sync is built on [file sync](file-sync.md): each memory store is a set of folders the same engine copies through the same repo, with merge rules for memory facts. If your memory lives in a folder no store knows, such as one a custom agent extension writes, sync that folder with `enplace files add <folder>`.

## How project keys work

`enplace` copies each store's memory folders into the memory git repo keyed by project, then copies other devices' updates back out.

Every store lays out the repo the same way: `<store>/<key>/<path>`. The key is one folder name, with each `/` written as `%2F`, so `claude/github.com%2Fyou%2Fapp/MEMORY.md` is the `MEMORY.md` of `github.com/you/app`. Commands that take a repo path, such as `memory rm`, also accept the key as it reads (`claude/github.com/you/app`). A device on this version moves files from the older nested layout on its first sync and pushes the move, so update every device; an older version cannot read the new layout.

- A git checkout's key is its `origin` remote identity (for example `github.com/you/app`).
- A folder inside your home directory with no remote uses `home/<path>`.
- Memory for a project not present on this device stays stored in the clone until the project appears locally.
- If two devices disagree on a project's key (for instance, one checkout has a remote and the other does not), `memory sync` reports `memory_key_mismatch` until both agree. Once you fix the checkout, the device whose key changed retires the old key and the other devices follow. With three distinct keys for one project, two devices can stop reporting the split while keeping their facts under their own keys.

## Topologies

`memory.toml` at the root of the memory repo sets how devices meet.

```mermaid
flowchart TB
  subgraph Remote["Option 1: Git remote"]
    R1["Laptop"] <-->|"Git"| Git["Shared git remote"]
    R2["Desktop"] <-->|"Git"| Git
  end

  subgraph Hub["Option 2: Hub device + mirror fallback"]
    C1["Laptop"] <-->|"SSH"| H["Hub bare repo"]
    H <-->|"backup / merge"| M["Git mirror"]
    C1 -.->|"when hub unreachable"| M
  end
```

- **Shared git remote (`central = "remote:<url>"`).** Every device fetches from and pushes to the same git URL. No machine needs to stay online. The initial poll interval is 15 seconds.
- **Hub device (`central = "device:<name>"`).** One designated device hosts a bare repo reached over SSH and backs it up to `mirror`. The initial poll interval is five seconds. Set `mirror_fallback = true` to let clients use the mirror while the hub is offline.

### Example `memory.toml`

```toml
central         = "device:workstation"
mirror          = "git@github.com:you/agent-memory.git"
mirror_fallback = true

[devices.workstation]
ssh       = "you@workstation"
bare_repo = "~/agent-memory.git"

[devices.laptop]

[resolver]
command   = ["claude", "-p", "--model", "haiku", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands", "--tools", ""]
timeout_s = 90
```

### Mirror backup and fallback

Without `mirror_fallback`, the hub pushes to `mirror` with `git push --mirror`, overwriting the mirror's refs. Treat it as a backup and do not push to it from elsewhere.

With `mirror_fallback = true` (requires `central = "device:<name>"` and a mirror URL with no embedded username or token):

- If a client cannot connect to the hub (connection refused or failed, not a slow hub), it syncs through the mirror and reports `memory_using_mirror`. Its next sync tries the hub first. SSH calls to the hub add `-o ConnectTimeout=10` unless `GIT_SSH_COMMAND` or `core.sshCommand` is set.
- If the mirror is unreachable as well, the client reports `memory_mirror_unreachable` and keeps commits locally.
- The hub merges the mirror into `main` at most every `mirror_poll_seconds` (under `[timing]`, default `60`) and before every push, reporting `memory_mirror_merged`, and publishes only `main` to the mirror by fast-forward.
- If the mirror has history the hub cannot merge, the hub leaves it alone and reports `memory_mirror_diverged` along with a `git push --force` command to reset the mirror's `main` to the hub's. It keeps syncing and rechecks after about a minute.

### Moving to a different hub or remote

Edit `central` in `memory.toml` on the device holding the current central copy first and push it. If moving to a new hub, run `enplace memory install` on the new hub to create its bare repo. Other devices pick up the new `central` on their next poll without restarting the watcher.

## Setup and commands

Run `enplace install` first, then join this device to your memory repo:

```sh
enplace memory install <repo-url>
```

`enplace watch` syncs on wake and after watched memory or user instruction files stop changing for two seconds. Set `timing.push_debounce_ms` to change that delay. Local edits to watched files do not wait for a remote poll.

- On the hub, the watcher checks the local bare repo's branch files without starting Git. It syncs on the first check, when the branch changes, and periodically to catch missed edits. That periodic sync runs every five minutes, or at the shorter `timing.mirror_poll_seconds` interval when mirror fallback is on.
- Clients and devices using a shared remote double the delay after each sync that reports no changes. Remote changes and edits outside watched folders can take up to five minutes to arrive on an idle device. A sync that applies changes restores the initial interval.
- Set `timing.poll_seconds.hub` or `timing.poll_seconds.remote` to change the initial interval. Failed syncs also back off. The watcher respects initial intervals longer than five minutes.

`install`, `sync`, `status`, `check-store`, `conflicts`, `deleted`, `restore` and `rm` also run as `enplace files <command>`.

| Command | What it does |
|---|---|
| `memory install <repo-url>` | Clone the repo to `~/agent-memory`, add this device to `memory.toml`, configure the hub if applicable, run a first sync, and restart the watcher when `--watch` is on. |
| `memory sync` | Run one pass: copy in, pull, merge, push, copy out. |
| `memory status` | Show stores, held memory, unresolved folders, conflict copies, and files deleted in the last 7 days (exits `1` when any need attention). |
| `memory check-store <id>` | Show how a store spec resolves local folders without writing (`--config <path>` checks a `memory.toml` before install). |
| `memory instructions list\|add\|remove` | List, register (`--user-dir`, `--user-file`, `--project-file`, `--disabled`), or remove custom instruction file specs. |
| `memory conflicts list\|show\|resolve` | List conflict copies, diff a copy against its live file, or settle one (`--keep live`, `--keep copy`, or `--from <file>` with `-` for stdin). |
| `memory deleted` | List files deleted on every device in the last 30 days, newest first, with the device that deleted each (`--all` lists every recorded deletion). |
| `memory restore <path>` | Bring a deleted file back on every device, or every deleted file under a folder (a path as `memory deleted` shows it, such as `claude/github.com/you/app/fact.md`). |
| `memory rm <path>` | Delete a synced file or project folder (repo path such as `claude/<key>/<file>` or `user-instructions/claude/CLAUDE.md`) everywhere. Deleting a folder needs `--yes`; `.conflicts`, `.git`, `memory.toml`, and whole stores are refused. |

Never edit or delete files inside the memory repo clone by hand.

## Exclusions and deletions

- Every project's Claude memory syncs by default, except built-in temp paths (`/tmp`, `/private/tmp`, `/var/folders`, `/private/var/folders`, and the Windows temp folder). Add private or work paths under `[exclude].paths` (for example `~/code/employer/**`).
- A memory folder whose project cannot be found for 10 minutes appears in `memory status`. Delete the folder or exclude it in `memory.toml`:

```toml
[exclude]
folders = ["~/.claude/projects/-private-tmp-*/memory"]
```

- Deleting a file from a memory folder deletes it on every device unless another device edited it first; in that case the edit wins and the file returns everywhere with no model call and no conflict copy.
- A missing file counts as deleted only when it was already missing when the sync began and is still missing about two seconds later, so an editor that saves by removing a file and renaming a new one into place does not delete it.
- Sync names each deletion on the device that made it and on the devices that apply it. Every deletion, including `memory rm`, leaves a record under `.deleted/` in the repo, and the repo's history keeps the last version, so `enplace memory restore <path>` brings a file back on every device.
- Removing or replacing a whole folder is not a deletion. If a memory folder is gone, or is a new folder at the same path (for example one an agent made again after it was removed), the next sync writes its files back from the clone. To delete an entire project's memory everywhere, run `enplace memory rm <store>/<key> --yes`.

## Conflict resolution

`memory install` writes the default `[resolver]` table into a new `memory.toml`.

- When two devices edit the same fact file, the resolver command merges both versions without deleting facts.
- Index files (`MEMORY.md`) merge line by line with no model call.
- With no `[resolver]` table, or if the resolver fails, times out, or returns invalid markdown, the newer file stays live and the other is saved under `.conflicts/<store>/<key>/<file>.<device>.<UTC time>.md`.
- `memory status` lists conflict copies, and sync reports each one under `Needs you` as `memory_conflict_copy`. Inspect with `enplace memory conflicts show <path>` and settle with `enplace memory conflicts resolve <path> --keep live|copy|--from <file>`.

## Connecting another agent's memory store

To sync memory from another agent, add a `[stores.<id>]` table to `memory.toml`. A custom store stays inactive until you add `enabled = true`. Test the spec with `enplace memory check-store <id>` until it exits `0`, then enable it.

The bundled [`managing-enplace-config`](../skills/managing-enplace-config/SKILL.md) skill includes a step-by-step schema guide for connecting a custom memory store that your coding agent can follow directly.

## Instruction files

Memory sync also carries agent instruction files through two built-in stores that are enabled by default:

| Store | Files | Key |
|---|---|---|
| `user-instructions` | Claude: `CLAUDE.md` in `CLAUDE_CONFIG_DIR` (`~/.claude`). Codex: `AGENTS.md`, `AGENTS.override.md` in `CODEX_HOME` (`~/.codex`). Pi: `AGENTS.md`, `CLAUDE.md`, `AGENTS.override.md` in `PI_CODING_AGENT_DIR` (`~/.pi/agent`). Antigravity: `GEMINI.md`, `AGENTS.md` in `~/.gemini`. | Agent name, so files land in the right config dir on each device |
| `project-instructions` | `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, and `GEMINI.md` at the root of each git checkout under `search_roots`, session-recorded checkouts, and their linked worktrees. | Project key |

### Git tracking and conflict rules

- Only **untracked** files sync. Tracked files already travel with their git repo and are never read into or overwritten by memory sync. If git cannot answer for a checkout, sync skips it and reports `memory_tracked_check_failed`. Symlinks (such as `CLAUDE.md -> AGENTS.md`) are skipped.
- If git later starts tracking a previously synced file, the synced copy stays in the memory repo for devices that still keep it untracked. Run `enplace memory rm <store>/<key>/<file>` once no device needs it.
- Before creating a missing project instruction file, `enplace` adds its path to a `# enplace-memory` block in the repo's `.git/info/exclude` so `git status` stays clean and a later pull bringing a tracked file can replace it. Use `git add -f` to commit such a file. `enplace` never removes lines from that block.
- Conflicting edits to instruction files bypass the LLM resolver. The newer file stays live and the other is saved under `.conflicts/`.
- Folders that are not git checkouts do not sync. `[exclude].paths` excludes checkouts from instruction sync as well as memory sync.

### Disabling or extending instruction stores

Turn off a built-in store in `memory.toml` (`enabled` is the only allowed key on these tables):

```toml
[stores.project-instructions]
enabled = false
```

Register proprietary instruction files (or override a built-in agent's list) with the CLI:

```sh
enplace memory instructions add gemini-cli --user-dir '{env:GEMINI_HOME|~/.gemini}' --user-file GEMINI.md --project-file GEMINI.md
enplace memory instructions add cursor --project-file .cursorrules --project-file .cursor/rules/local.mdc
enplace memory instructions list
enplace memory instructions remove cursor
```

You can also declare them in `memory.toml` (`[instructions.<id>]`) or `enplace.toml` (`[agents.<id>.instructions]`). Both accept `user = { dir, files }` (`~`, `{home}`, and `{env:NAME|fallback}` expand in `memory.toml`; `{home}` in `enplace.toml`) and `project = [...]` (checkout-relative paths). Pass `--disabled` (or `enabled = false` in `memory.toml`) to disable syncing for an agent:

```toml
[instructions.gemini-cli]
user    = { dir = "{env:GEMINI_HOME|~/.gemini}", files = ["GEMINI.md"] }
project = ["GEMINI.md"]

[instructions.cursor]
project = [".cursorrules", ".cursor/rules/local.mdc"]
```

Verify placements before syncing with `enplace memory check-store user-instructions` or `enplace memory check-store project-instructions`.
