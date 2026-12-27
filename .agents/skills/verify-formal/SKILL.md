---
name: verify-formal
description: Check a change to enplace against its verification. The delivery check runs the real sync over every agent, reach form and scope in a bound and checks each agent loads exactly what the policy turns on; older TLA+ and Lean models cover the sync lock, file replace, replay, capture and exit codes. Use when a change touches rendering, policy resolution, agent definitions or sync, when a model file changes, before marking a PR ready, or to read a failure from `npm run verify:delivery` or `npm run verify:formal`.
---

# Verify enplace

## The delivery check

**Property.** After a sync, every agent in every scope loads each managed skill and MCP server exactly where `effective(policy, agent, repo)` in `src/policy/resolve.ts` says it is on, unless the run reported that item. A second identical sync changes nothing.

**Harm if broken.** An agent silently runs without a skill or server the user turned on, or with one the user turned off, and `enplace` tells the user nothing.

**How it checks.** It runs the real `sync()` from `src/sync.ts` (pull, intake, capture, external, commit, render) against a scratch HOME with a bare remote, then reads each agent's own files back and compares them with `effective()`. TypeScript has no practical verifier, so this is a bounded exhaustive check of the real code, not a proof and not a hand model. Every configuration in the bound runs; nothing outside it is covered.

**The bound** (`verify/delivery/space.ts`, all data):

- Agents: `claude`, `codex`, `pi`, `antigravity`.
- Items: one skill and one server per reach form: everywhere; off; only repo a; everywhere except repo a; only repo c; everywhere except repo c; only X, everywhere except X, and X denied in repo a for each agent; user scope only; retired (skill only). Every form is its own item in one policy, so pairs of forms are not enumerated; the planners decide each item by name.
- Environments: repo a ships its own tracked copy of every skill or not; Pi and Codex trust the checkouts or not; a full sync, or `sync --here` in repo a after a full sync with everything on, or with everything off. Twelve in all.
- Scopes where a session starts: checkout a, a linked worktree of a, checkout b, a plain folder outside git (compared with `effective(…, null)`), and repo c outside `search_roots`, which the device never discovered.

That is 9,360 cells. The twelve environments run side by side, one process each, and a run takes about 8 seconds on an Apple Silicon laptop.

**What it assumes about the agents** (`verify/delivery/agents.ts`, top comment). Claude, Pi and Codex follow their documented loading rules as `docs/repo-items-and-overlays.md` restates them. Antigravity's skill folders (`~/.gemini/config/skills` and the folders `~/.gemini/config/skills.json` lists) come from agy 1.5.30's bundled docs; its server and trust rules come only from `src/agents/antigravity.ts`. Linked worktrees share the main checkout's Claude local servers and Codex trust. If an agent changes how it loads skills or servers, change `agents.ts` first.

**What it leaves out.**

- Item kinds: plugins, sources, hooks and native-mode skills; skills and servers that only a repo ships, and `repo_copy`; servers that carry credentials.
- Files a repo tracks beyond its own skill copies: tracked-file overlays and take-over, a committed Claude `skillOverrides` "off", and override entries a person wrote by hand.
- Reach forms with groups or globs, and `on` lists other than the two-rectangle "X denied in repo a" forms.
- Places: more than one checkout per repo, a checkout recorded earlier that now lies outside `search_roots`, and `--here` run from a linked worktree.
- Concurrent syncs, crashes, and the dashboard.

One kind of `--here` mismatch is excused and counted, and the run prints the count: a cell where the policy newly turns an item on at user scope, because only a full sync places at user scope. The other direction is not excused. An item `--here` keeps at user scope after its entry turned it off must be reported as `reach_gap`, and an unreported one fails.

### Run it

```sh
npm run verify:delivery                             # every environment, about 8 seconds
DELIVERY_ONLY='full sync$' npm run verify:delivery  # environments whose description matches the regex
```

`DELIVERY_ONLY` is a regular expression matched against the environment's description, such as `no repo copy, trusted, full sync`. Every `--here` description ends in `after a full sync with everything on` or `off`, so `'full sync'` without the `$` matches all twelve.

It is outside `npm test` (`vitest.config.ts` excludes `verify/`). Run it when a change touches any of:

- `src/render/` (links, overrides, mcp, exports, skill-manifest), `src/policy/` (parse, reach, resolve), `src/agents/`, `src/ships.ts`, `src/external.ts`, `src/device.ts`, `src/surfaces.ts`, `src/output.ts`;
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
- **A recorded line is missing**: a finding was fixed. Confirm by reading the line's cells, then run `DELIVERY_RECORD=1 npm run verify:delivery` and check that the `findings.json` diff removes only what the fix addressed. Record with every environment: `DELIVERY_RECORD=1` rewrites the whole file from the run, so with `DELIVERY_ONLY` set it drops the recorded lines of every environment the regex skipped.
- **A line that starts with the environment** is about the sync itself, not a cell. Each is always a bug:
  - `the sync changed the entries of …`: the measured sync rewrote checked entries in the policy it was given.
  - `second sync changed: …`, `second sync changed what an agent loads`, `second sync rewrote <files>`: the second identical sync is not idempotent. The file comparison covers every file under the scratch HOME outside the skills clone and `.git` folders, including `~/.config/enplace/antigravity`, which holds Antigravity's user skill links. The rest of `~/.config/enplace` is state every sync stamps and is left out.

Never record a new failing line to make the run pass without the user's agreement, and never narrow `space.ts` or add to `EXCUSES` in `verify/delivery/harness.ts` without citing the code or doc that promises the behaviour.

### Prove the check still bites

After editing `verify/delivery/`, break the real code on purpose and confirm the run fails, then restore it (`git diff src` empty). Four breaks that must fail:

1. In `planOverrides` (`src/render/overrides.ts`), skip the Claude `skillOverrides` write: Claude rows appear for "everywhere except repo a", "user scope only" and "claude denied in repo a".
2. In `planLinks` (`src/render/links.ts`), drop the demotion so a demoted agent keeps its user link: Pi, Codex and Antigravity rows appear in checkout a in the full-sync environments, Pi's only in the trusted ones.
3. In `planLinks` and in `planMcp` (`src/render/mcp.ts`), delete the `reach_gap` notes a `--here` sync adds for items it keeps at user scope: skill and server rows appear in checkout a for every agent in the `--here … everything on` environments.
4. In `applyLinks` (`src/render/links.ts`), rewrite an intact owned link under `~/.config/enplace/antigravity/skills` with another spelling of the same target, without adding to `changed`: the full-sync environments show `second sync rewrote .config/enplace/antigravity/skills/…`.

### Extend it

Each dimension is a list in `space.ts`, and one code path in `harness.ts` consumes it. A new agent goes in `AGENTS` with its read-back in `agents.ts`; a new reach form, environment or scope is a new row. Each environment is one process (`vitest.verify.config.ts`), so a new environment adds a process, not wall time, until the machine runs out of cores. A sync that commits spawns about 26 git processes and one that finds nothing to do about 14, and an environment runs two or three syncs; keep the run under a minute. After changing the space, rerun with `DELIVERY_RECORD=1`, review every new line as above, and update this section's bound.

### Recorded findings (2026-12-26)

None. Six earlier findings are now reported rather than fixed: a skill moved out of user scope, a "user scope only" skill or server outside `search_roots`, a `--here` that leaves a user link, and Antigravity's repo skill copy and repo-only server (all `reach_gap`, under Unchanged).

### Coverage record

| Check | Code it runs | Assumptions to recheck | Confirmed at |
|---|---|---|---|
| delivery | `src/sync.ts` `sync()` and everything it calls; `effective()` as the oracle | `verify/delivery/agents.ts` read-back rules; `REPORTED` and the scope rules in `verify/delivery/reported.ts`; `EXCUSES` and the second-sync snapshot in `verify/delivery/harness.ts` | `12174cf` |

Because the check runs the real code, a code change cannot leave it describing old code. What can go stale is the read-back in `agents.ts`, the reason codes and note scopes `reported.ts` counts, and the excuses and snapshot in `harness.ts`. To see what changed since the record, run:

```sh
git log --oneline 12174cf..HEAD -- src/agents src/surfaces.ts src/render/skill-manifest.ts src/output.ts docs/repo-items-and-overlays.md verify/delivery/reported.ts verify/delivery/harness.ts
```

Move the commit forward only after you have reread each changed agent definition against `agents.ts`, each new reason code or note scope in `src/output.ts` against `reported.ts`, and the run passes.

## Older models

These hand-written models predate the delivery check and are kept until each is rebuilt from the code: TLA+ in `tla/` (`ClaudeRetry`, `ConnectorConvergence`, `FileReplace`, `ReplayTransaction`, `ResultAggregation`, `SkillAdoption`, `SyncLock`) and Lean in `lean/Model/` (`CredentialFlow`, `OutcomeAlgebra`, `PolicyReplay`, `PolicyResolution`). `tla/README.md` and `lean/README.md` state each guarantee and its bounds. They are transcriptions: after a code change, a pass means something only once you have confirmed the model still describes the code.

```sh
npm run verify:formal                              # list models and the toolkit folder
npm run verify:formal -- --changed                 # smoke tier of models whose header names a changed file
npm run verify:formal -- FileReplace --mutations
npm run verify:formal -- --changed --full          # ready check, once, last step on a branch
npm run verify:formal -- --all                     # smoke tier of every model
npm run verify:formal -- --all --full --mutations  # everything
```

- `--changed` compares with the merge-base with `origin/main`. On a branch equal to `origin/main` it selects nothing and prints `Nothing to verify`, so use `--all` or a model name to recheck the models against the code as it stands.
- The runner downloads the agent-formal-verify scripts (GPL-3.0, fetched, never copied in) at the commit pinned in `TOOLKIT` in `scripts/verify-formal.mjs`, into `~/.cache/enplace-verify-formal/<pin>/`. TLC is not downloaded: save `tla2tools.jar` v1.7.4 as `~/.cache/tla/tla2tools-v1.7.4.jar`. TLA+ needs a JDK 17+ and `python3` 3.9+; Lean installs its pinned toolchain through `elan`.
- It refuses to run on Windows because `bash` resolves to WSL there. Run it from macOS, Linux or a WSL shell whose `git` can read the checkout; a Windows-side worktree needs a `git` wrapper that calls `git.exe`.
- Every `.matrix` ends with a `#@ smoke` section. `tests/scripts/verify-formal.test.ts` requires one smoke block per full block, each repeating that block's `spec` and `check` lines and holding exactly one of its runs, so a block or check added above the marker needs its smoke copy.
- When a model's step changed in your diff, edit the action that cites that code to match, never the property, then run it. If the failure's trace is something the code can do, it is a finding: report it and do not weaken the property. If a step is impossible in the code, fix the model and cite the code. Read every TLA+ result with the `/statechart` skill, which tells the shortest failing path in plain words.
- A Lean `.statements` change fails the check by name. Re-freeze only after a production change, a contradicting vector test, or an evidenced change of guarantee: `bash <toolkit>/scripts/lean-check.sh <repo>/lean --freeze <file.lean>`.
- Each model header names the files it follows. The table gives the commit at which each model was last reread against those files and passed. That is not the last commit that edited the model: a rename or a re-freeze edits model files without rereading them against the code. `git log --no-merges --oneline <commit>..HEAD -- <files>` shows the drift.

| Model | Confirmed at | Notes |
|---|---|---|
| `ConnectorConvergence`, `FileReplace`, `ReplayTransaction`, `ResultAggregation` | `12174cf` | |
| `SyncLock` | `12174cf` | Records B2 as the reach `OrphanedLock`, not a property: a put-back can restore the lock body of a process that has already finished, and the lock then reads busy until that process exits or the one-hour cap passes. Low likelihood. |
| `OutcomeAlgebra`, `PolicyResolution` | `12174cf` | |
| `PolicyReplay` | `12174cf` | States two gaps as the code has them (`lean/README.md`): R1, the replay drops an edit to a table it never compares; R2, a local `pin` or `follow` replaces a different remote one. |
| `ClaudeRetry` | blocked, last `275ef4a` | B1: a Claude CLI call that throws after another server's add failed in the same run loses that server's pending-add marker. With one server, a `claude mcp remove` that times out after its write records no marker either; the model takes a failed or thrown remove to have changed nothing, and the fix must cover this case too. The failing two-server run is kept as a comment in `tla/ClaudeRetry.matrix`, and no run with two or more servers has a thrown call. |
| `SkillAdoption` | blocked, last `275ef4a` | B3: a cross-filesystem rollback ignores `moveDir`'s `source_left` result. The failing run is kept as a comment in `tla/SkillAdoption.matrix`, and no run injects that failure. |
| `CredentialFlow` | blocked, last `41f6af3` | C1: `src/redact.ts:7` does not list `pat`, `pwd` or `bearer`, which the classifier treats as credential names, so the model's classifier leaves them out. C2, a token attached to a header flag as in `--header=<token>`, is also open and pinned by two vectors. |

A blocked model describes the code at `12174cf` except for the step its bug sits on, and its checks pass without that step. Do not move its commit until the bug is fixed in product code. The bug's outcome is written into `ClaudeRetry`'s `Abort` action and the `rollbackRemove` branch of `SkillAdoption`'s `Rollback`, so update that action to the fixed code first, then add the commented run back to the matrix (for `CredentialFlow`, restore the three names to the classifier), rerun, and record the commit you checked.

When one of these is rebuilt from the code, delete the old model in the same change and move it into its own section above.
