# Sync and triggers

A sync brings your skills repo, upstream sources, and every local agent config into agreement in one pass.

## The sync pipeline

```mermaid
flowchart LR
  Pull["1. Pull repo and fetch sources"] --> Adopt["2. Adopt settled skills"]
  Adopt --> Capture["3. Capture native edits"]
  Capture --> Push["4. Commit and push"]
  Push --> Render["5. Render links, MCPs, plugins, overlays"]
```

Sync runs whenever you invoke `enplace sync`, whenever a CLI command edits `enplace.toml`, and from any background trigger you enabled with `enplace install`.

Intake, capture and rendering share one list of checkouts per run. Sync saves each worktree's Git index listing under `~/.cache/enplace/indexes`. The listing contains paths, blob IDs, modes, stages and flags. If the index changes or a saved listing is unreadable, enplace asks Git again. A dry run can read this cache and never updates it.

## Background triggers

Each trigger is optional and stored under `[triggers]` in `~/.config/enplace/device.toml`:

- **`--git-hooks`** installs a `post-checkout` hook in checkouts under `search_roots` (so new worktrees get their skill links immediately) and a `post-merge` hook (so tracked-file overlays return after a merge pull). Git hooks print nothing and always exit `0`, so a broken sync never blocks a git workflow.
- **`--timer`** schedules a sync every 20 minutes using launchd on macOS, a systemd user timer on Linux, or Task Scheduler on Windows.
- **`--watch`** runs a long-lived watcher that waits for edited config or skill folders to settle before syncing. It checks for settled library edits every 30 seconds, even offline. If you configured a memory repo, it also runs the [memory daemon](memory-sync.md).

The watcher first checks the skills repo remote with `git ls-remote` after 30 seconds. Each unchanged result doubles the delay up to five minutes. If the remote is unreachable, the delay can reach ten minutes. When the branch advances, the watcher requests a sync and checks every 30 seconds until the clone catches up.

## Locking and failure recovery

If Git fails to list the checkouts, sync stops before intake, capture and rendering. Fix the reported checkout and run `enplace sync` again.

A lock prevents overlapping syncs on the same device. A manual sync waits up to 60 seconds. If the lock is still held, it prints `Sync skipped.` and exits `2` (`status: "refused"` with lock holder `pid` under `--json`).

The watcher keeps one pending sync when the lock is busy. It retries after five seconds and doubles the delay up to one minute. Later edits join the pending sync.

If the pull cannot proceed because the local skills clone is dirty, ahead, diverged, or offline, `enplace` preserves the last known good rendered state and `enplace status` reports the reason.

A file in the skills clone marked `skip-worktree` or `assume-unchanged` hides your local edit from `git status`, but git still refuses to pull a remote change to that file. `enplace` reports this as `flagged_clone`, names the files, and gives the `git update-index` commands that clear the flags.

## Checkout discovery

Sync renders every checkout found under `search_roots` plus every checkout previously recorded on this device. Running `enplace sync` or `enplace sync --here` inside a checkout outside `search_roots` records that checkout so future syncs continue to render it.

Earlier builds triggered sync from every agent session using hooks inside agent settings and a Pi extension. The first `sync` or `install` on a current build removes `enplace`'s entries from those files while leaving all other hooks intact.

## Settle windows

Two settle timers keep sync from interrupting work in progress:

- **Skill adoption (10 minutes).** A new skill folder created inside an agent's user skills directory is adopted into the library only after it has been untouched for 10 minutes.
- **Library edits (1 minute).** An edit inside a library skill folder is committed and pushed once the folder has been untouched for one minute. Sync commits only the files it wrote itself, so edits still in progress wait.
