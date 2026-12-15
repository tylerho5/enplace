# Memory and instruction files

Memory sync copies agents' per-project memory and untracked instruction files (`CLAUDE.md`, `AGENTS.md`, their local and override files, and `GEMINI.md`) between devices through the memory git repo. Claude Code memory and those instruction files require no extra setup.

Never edit or delete files inside the memory repo clone directly.

| Goal | Command or action |
|---|---|
| Join this device to the memory repo | `enplace memory install <memory-repo-url>` (run after `enplace install`) |
| Run one memory sync pass or check status | `enplace memory sync`; `enplace memory status` |
| List conflict copies | `enplace memory conflicts list` |
| Diff a conflict copy against its live file | `enplace memory conflicts show <path>` |
| Settle a conflict copy across devices | `enplace memory conflicts resolve <path> --keep live` or `--keep copy` or `--from <merged-file>` (`-` reads stdin) |
| See what was deleted, and by which device | `enplace memory deleted` (`--all` past 30 days) |
| Undo a deletion everywhere | `enplace memory restore <store>/<key>/<file>`, or a folder path to restore every deleted file under it |
| Delete one synced file everywhere | `enplace memory rm <store>/<key>/<file>` (find `<key>` via `memory status`) |
| Delete a whole project's synced memory everywhere | `enplace memory rm <store>/<key>` **(plan)** |
| Register another agent's instruction files (`.cursorrules`, `GEMINI.md`) | `enplace memory instructions add <id> [--user-dir <dir> --user-file <file>] [--project-file <file>] [--disabled]` |
| List or remove registered instruction specs | `enplace memory instructions list`; `enplace memory instructions remove <id>` |
| Verify which instruction files will sync | `enplace memory check-store user-instructions`; `enplace memory check-store project-instructions` |
| Sync a file or folder: untracked notes inside a checkout (`.claude/plans`), or a folder under home such as a custom agent's memory | `enplace files add <path>` (inside a git checkout it syncs for that project only; elsewhere under home on every device); `enplace files list`; `enplace files remove <path>`. Files that look like credentials never sync, in any store, and show as `memory_file_held`; credential folders such as `~/.ssh`, `~/.aws`, `~/.docker` and `~/.kube` are refused as paths |
| Exclude a project from memory and instruction sync | Add its path glob to `[exclude].paths` in `memory.toml` |

To connect another agent's memory store via a `[stores.<id>]` spec in `memory.toml`, read [memory-stores.md](memory-stores.md).
