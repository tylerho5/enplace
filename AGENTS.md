# Agent instructions

## Public descriptions and examples

- Never identify the user's personal setup in pull requests, issues, commits, documentation, or test fixtures. Describe the behavior in general terms. Use fictional examples in place of personal repo names, machine names, local paths, and configuration details.

## Checks

- While you work, run `npm run typecheck` and `npm test`. `npm test` is code-only and starts no `java` or `lake` process.
- The formal models (`tla/`, `lean/`) are opt-in. Run `npm run verify:formal -- --changed --full` once, as the last step on a branch before the PR is marked ready. Never run it mid-branch.
- The `verify-formal` skill in `.agents/skills/verify-formal/` says when a change needs `npm run verify:delivery` or a formal model, how to run and read each check, and how to keep them in step with the code. Read it before you change rendering, policy resolution, agent definitions or sync.
- `npm run verify:delivery` runs the real sync over a bounded space of agents, reach forms and scopes, outside `npm test`. Run it when the skill says a change touches it, and once before the PR is marked ready.
- `verify:formal` downloads its pinned toolkit on first use. By default it runs each matrix's smoke section, the quick tier; `--full` runs the whole matrix and `--mutations` adds the mutation checks.
- After you fix a formal failure, run `npm test`, then rerun only the failing model's smoke tier: `npm run verify:formal -- <model>`. The ready check still runs the full tier.
- `npm run verify:formal` with no arguments lists the models.
