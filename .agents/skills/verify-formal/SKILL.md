---
name: verify-formal
description: Check a change to enplace against its verification. The delivery check runs the real sync over every agent, reach form and scope in a bound and checks each agent loads exactly what the policy turns on; older TLA+ and Lean models cover the sync lock, file replace, replay, capture and exit codes. Use when a change touches rendering, policy resolution, agent definitions or sync, when a model file changes, before marking a PR ready, or to read a failure from `npm run verify:delivery` or `npm run verify:formal`.
---

# Verify enplace

## The delivery check

**Property.** After a sync, every agent in every scope loads each managed skill and MCP server exactly where `effective(policy, agent, repo)` in `src/policy/resolve.ts` says it is on, unless the run reported that item. A second identical sync changes nothing.

**Harm if broken.** An agent silently runs without a skill or server the user turned on, or with one the user turned off, and `enplace` tells the user nothing.

**How it checks.** It runs the real `sync()` from `src/sync.ts` (pull, capture, commit, render) against a scratch HOME with a bare remote, then reads each agent's own files back and compares them with `effective()`. TypeScript has no practical verifier, so this is a bounded exhaustive check of the real code, not a proof and not a hand model. Every configuration in the bound runs; nothing outside it is covered.

**The bound** (`verify/delivery/space.ts`, all data):

- Agents: `claude`, `codex`, `pi`, `antigravity`.
- Items: one skill and one server per reach form: everywhere; off; only repo a; everywhere except repo a; only X, everywhere except X, and X denied in repo a for each agent; user scope only; retired (skill only). Every form is its own item in one policy, so pairs of forms are not enumerated; the planners decide each item by name.
- Environments: repo a ships its own tracked copy of every skill or not; Pi and Codex trust the checkouts or not; a full sync, or `sync --here` in repo a after a full sync with everything on, or with everything off. Twelve in all.
- Scopes where a session starts: checkout a, a linked worktree of a, checkout b, a plain folder outside git (compared with `effective(…, null)`), and repo c outside `search_roots`, which the device never discovered.

That is 8,400 cells. A run takes about four minutes.

**What it assumes about the agents** (`verify/delivery/agents.ts`, top comment). Claude, Pi and Codex follow their documented loading rules as `docs/repo-items-and-overlays.md` restates them. Antigravity's rules come only from `src/agents/antigravity.ts` and are not checked against the agent itself. Linked worktrees share the main checkout's Claude local servers and Codex trust. If an agent changes how it loads skills or servers, change `agents.ts` first.

**What it leaves out.** Plugins, sources and native-mode skills; more than one checkout per repo; reach forms with groups, globs or several `on` rectangles; concurrent syncs and crashes; the dashboard. `--here` cells whose user-scope placement changed are excused, because only a full sync moves user scope; the run prints that count.

### Run it

```sh
npm run verify:delivery                          # every environment, about 4 minutes
DELIVERY_ONLY='full sync' npm run verify:delivery  # environments whose description matches the regex
```

It is outside `npm test` (`vitest.config.ts` excludes `verify/`). Run it when a change touches any of:

- `src/render/` (links, overrides, mcp, exports, hidden), `src/policy/` (parse, reach, resolve), `src/agents/`, `src/ships.ts`, `src/external.ts`, `src/device.ts`, `src/surfaces.ts`;
- the render or capture stages of `src/sync.ts`;
- `verify/delivery/` itself.

Run it once more as the last step before a PR touching those files is marked ready.

### Read the result

`verify/delivery/findings.json` records, per environment, the failing lines the code shows today. The run passes when every environment shows exactly its recorded lines. Each line reads:

```
<item kind> <reach form>: <agent> in <scopes>: <item id> <verdict>; <what was reported>; <environment>
```

The verdict is `loads but policy says off` or `policy says on but does not load`, and the `--here` forms add `… the --here sync changed it` for a scope the sync should not have touched.

- **A new line** means the change broke delivery, or exposed a gap. Reproduce it with `DELIVERY_ONLY` set to its environment. Then decide which side is wrong:
  - **Real bug.** The agent's files really do give it the wrong set, and nothing in the run's Needs-you or Unchanged output names the item. Report it in plain words (the line already is) and fix the code, or record it only if the user agrees it is a known finding.
  - **Reported but not recognized.** The run did name the item with a reason code `verify/delivery/reported.ts` does not count. Add the code there only if it truly tells the user this item is not where the policy says.
  - **Read-back error.** `agents.ts` reads a file the agent does not read, or misses one it does. Fix `agents.ts` and cite the agent's documented behaviour in its comment.
- **A recorded line is missing**: a finding was fixed. Confirm by reading the line's cells, then run `DELIVERY_RECORD=1 npm run verify:delivery` and check that the `findings.json` diff removes only what the fix addressed.
- **A line about the second sync** (`changed …`, `the sync changed the entries of …`): sync is not idempotent for that environment. That is always a bug.

Never record a new failing line to make the run pass without the user's agreement, and never narrow `space.ts` or add to `EXCUSES` in `verify/delivery/harness.ts` without citing the code or doc that promises the behaviour.

### Prove the check still bites

After editing `verify/delivery/`, break the real code on purpose and confirm the run fails, then restore it (`git diff src` empty). Two breaks that must fail:

- In `planOverrides` (`src/render/overrides.ts`), skip the Claude `skillOverrides` write: Claude rows appear for "everywhere except repo a" and "user scope only".
- In `planLinks` (`src/render/links.ts`), drop the demotion so a demoted agent keeps its user link: Pi and Codex rows appear in checkout a.

### Extend it

Each dimension is a list in `space.ts`, and one code path in `harness.ts` consumes it. A new agent goes in `AGENTS` with its read-back in `agents.ts`; a new reach form, environment or scope is a new row. Keep the run near five minutes: every sync spawns about 35 git processes. After changing the space, rerun with `DELIVERY_RECORD=1`, review every new line as above, and update this section's bound.

### Recorded findings (2026-12-12)

All unreported on the code at the sync commit below:

1. Pi, Codex and Antigravity lose a skill in a plain folder and in an undiscovered repo when its reach excludes repo a or is user scope only: `planLinks` demotes the user link into the discovered checkouts.
2. Claude loads a "user scope only" skill in an undiscovered repo: its `skillOverrides` hide is written only in discovered checkouts.
3. Antigravity loads repo a's committed skill copy where the policy says off: it has no lever and nothing reports `cannot_enforce`.
4. After `--here` in repo a, Pi, Codex and Antigravity keep a skill there that the policy now excludes: demotion waits for a full sync.
5. Antigravity never loads a server reached "only repo a": it has no project MCP file and nothing reports it.
6. Pi and Codex load a "user scope only" server in an undiscovered repo where the policy says off: the hide is written only in discovered checkouts, and the `cannot_enforce` notes for this server name other agents and repos a and b.

### Coverage record

| Check | Code it runs | Assumptions to recheck | Confirmed at |
|---|---|---|---|
| delivery | `src/sync.ts` `sync()` and everything it calls; `effective()` as the oracle | `verify/delivery/agents.ts` read-back rules; `EXCUSES` in `verify/delivery/harness.ts` | `92c0488` |

Because the check runs the real code, a code change cannot leave it describing old code. What can go stale is the read-back in `agents.ts` and the excuses. To see what changed since the record, run `git log --oneline 92c0488..HEAD -- src/agents src/surfaces.ts docs/repo-items-and-overlays.md`. Move the commit forward only after you have reread each changed agent definition against `agents.ts` and the run passes.

## Older models

These hand-written models predate the delivery check and are kept until each is rebuilt from the code: TLA+ in `tla/` (`ClaudeRetry`, `ConnectorConvergence`, `FileReplace`, `ReplayTransaction`, `ResultAggregation`, `SkillAdoption`, `SyncLock`) and Lean in `lean/Model/` (`CredentialFlow`, `OutcomeAlgebra`, `PolicyReplay`, `PolicyResolution`). `tla/README.md` and `lean/README.md` state each guarantee and its bounds. They are transcriptions: after a code change, a pass means something only once you have confirmed the model still describes the code.

```sh
npm run verify:formal                          # list models and the toolkit folder
npm run verify:formal -- --changed             # smoke tier of models whose header names a changed file
npm run verify:formal -- FileReplace --mutations
npm run verify:formal -- --changed --full      # ready check, once, last step on a branch
```

- The runner downloads the agent-formal-verify scripts (GPL-3.0, fetched, never copied in) at the commit pinned in `TOOLKIT` in `scripts/verify-formal.mjs`, into `~/.cache/enplace-verify-formal/<pin>/`. TLC is not downloaded: save `tla2tools.jar` v1.7.4 as `~/.cache/tla/tla2tools-v1.7.4.jar`. TLA+ needs a JDK 17+ and `python3` 3.9+; Lean installs its pinned toolchain through `elan`.
- It refuses to run on Windows because `bash` resolves to WSL there. Run it from macOS, Linux or a WSL shell whose `git` can read the checkout; a Windows-side worktree needs a `git` wrapper that calls `git.exe`.
- When a model's step changed in your diff, edit the action that cites that code to match, never the property, then run it. If the failure's trace is something the code can do, it is a finding: report it and do not weaken the property. If a step is impossible in the code, fix the model and cite the code. Read every TLA+ result with the `/statechart` skill, which tells the shortest failing path in plain words.
- A Lean `.statements` change fails the check by name. Re-freeze only after a production change, a contradicting vector test, or an evidenced change of guarantee: `bash <toolkit>/scripts/lean-check.sh <repo>/lean --freeze <file.lean>`.
- Each model header names the files it follows. Their sync commits are the last commit that edited the model; none has been reread against the code since. `git log --no-merges --oneline <commit>..HEAD -- <files>` shows the drift.

| Model | Last edited at |
|---|---|
| `ClaudeRetry`, `ResultAggregation`, `SkillAdoption`, `SyncLock` | `275ef4a` |
| `ConnectorConvergence` | `03c84b0` |
| `FileReplace` | `4112d6c` |
| `ReplayTransaction` | `9386c31` |
| `CredentialFlow`, `OutcomeAlgebra`, `PolicyReplay`, `PolicyResolution` | `983e9f8` |

When one of these is rebuilt from the code, delete the old model in the same change and move it into its own section above.
