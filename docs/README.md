# Documentation

Read the guides in order to set up `enplace`, or jump straight to the topic you need.

## Setup and core concepts

- [Getting started](getting-started.md) covers installation, background triggers, importing existing configs, pinned agent homes, and local builds.
- [Policy reference](policy.md) documents `enplace.toml`, reach expressions, repo groups, parser validation, and device inventory files.
- [CLI reference](cli.md) lists every command, flag, exit code, output section, and `--json` field.

## Managed items

- [MCP servers](mcp-servers.md) covers local and remote servers, OAuth per agent, `native.<agent>` tables, capture rules, `ignore`, and `secret set`.
- [Hooks](hooks.md) covers `[hook.<name>]` entries, what a hook script sees, the file each agent gets, ownership, and Codex trust.
- [Sources and plugins](sources-and-plugins.md) covers pinned upstream skill repos (`flat` and `native` modes, `--follow` replay) and agent plugins.
- [Repo items and tracked overlays](repo-items-and-overlays.md) covers repo-shipped skills and MCP servers (`--repo-copy`), `skip-worktree` overlays, and `park`.

## Operations and sync

- [The dashboard](dashboard.md) covers `enplace ui`, `enplace serve`, plan confirmation, hub serving, and device tokens.
- [Sync and triggers](sync-and-triggers.md) explains the sync pipeline, timers, file watcher, git hooks, locking, and settle windows.
- [File sync](file-sync.md) covers syncing files and folders you choose, under home or inside one project, and the credential guard.
- [Memory and instruction sync](memory-sync.md) covers memory topologies, mirror fallback, conflict resolution, custom stores, and instruction file sync.
- [Safety and platforms](safety-and-platforms.md) lists what `enplace` never touches, how credentials are stored, and OS-specific details.

## Agent skill

The bundled `managing-enplace-config` skill lives in [`skills/managing-enplace-config/SKILL.md`](../skills/managing-enplace-config/SKILL.md).
