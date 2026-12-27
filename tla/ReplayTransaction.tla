---- MODULE ReplayTransaction ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: how a diverged clone's own commits are moved onto the
   remote. The clone has local-only commits enplace wrote, the remote moved
   on, and the user (or an agent) keeps working in the clone while the sync
   runs. enplace builds the result in a scratch worktree, by rebase or by
   semantic replay, and lands it in the clone with `git reset --keep`. The
   question is whether any ordering of the sync's steps, the user's edits and
   commits, a failure or a crash can lose an uncommitted edit, move the branch
   off a commit the user made, or land a result that was never built.

   Sources followed:
     src/repo.ts:115-138  pull: a dirty clone returns before any integration
                          (126); ahead and behind runs rebaseOwnCommits (131)
     src/repo.ts:193-197  rebaseOwnCommits: the authorship check, then
                          integrateOwnCommits
     src/repo.ts:204-227  integrateOwnCommits: reads the original HEAD (205)
                          and refuses a detached one (206-207); planReplay
                          (209); the scratch build (211-219: rebase unless a
                          commit carries a follow move, then replay); the
                          refusal when nothing was built (220); the guard that
                          HEAD and the branch are unchanged (221-222);
                          `reset --keep <built>` (223-224); dropBackupTags
     src/repo.ts:235-250  withScratch: sweepScratch (236), `worktree add
                          --detach` (242-243), the build (244), then `worktree
                          remove --force`, rmSync and a prune fallback in the
                          finally (245-249), all before it returns
     src/repo.ts:253-271  sweepScratch: removes a scratch worktree a killed
                          sync left behind once it is ten minutes old (266,
                          STALE_LOCK_MS at 740), and leaves a younger one
     planReplay           read-only: merge base, the both-sides agreement
                          check, op replay over git objects, all served by one
                          cat-file process; null refuses, and a policy it
                          cannot read is null
     applyReplay          inside the scratch worktree only: `reset --hard`,
                          checkout and rm of the local commits' paths from git
                          objects, the policy text, commit
     pushWithRetry        a rejected push fetches and runs the same
                          integrateOwnCommits before pushing again

   The run, in order: Check, Plan, Sweep, Add, Rebase (skipped when Moves),
   Replay (when the rebase failed or was skipped), Cleanup, Guard, Land. The
   cleanup is withScratch's finally, so it runs after a build and after a
   refusal alike, and before the guard: by the time the result lands, the
   scratch worktree is gone and only the built commit's id is left. A crashed
   process skips whatever came next, so a crash between Add and Cleanup leaves
   its scratch worktree registered until a later run's Sweep finds it old
   enough.

   Assumptions:
   - Every git command is atomic: a failure or a kill leaves the repository as
     it was before that command, and a kill lands between commands. In
     particular `reset --keep` either moves HEAD and rewrites only the files
     that differ between HEAD and the target, or refuses and changes nothing.
   - `reset --keep` refuses when a file that differs between HEAD and the
     target has an uncommitted change. An edit to any other file stays.
   - The user acts concurrently with every step: at most one uncommitted edit
     (to a file the result changes, or to one it does not) and at most one
     commit, each at any point of the run.
   - The guard and `reset --keep` are separate commands, so a user commit can
     land between them. `reset --keep` does not refuse that commit (it is not
     an uncommitted change), so the branch moves off it and only HEAD's reflog
     still names it. The model keeps that window and checks that it is the only
     way a user commit leaves the branch.
   - A stray worktree's age is fixed for the run (StrayYoung). A young one
     belongs to a sync that may still be running, or to one killed less than
     ten minutes ago.
   Omitted:
   - Op computation and TOML text. planReplay and applyOp are opaque: a replay
     that refuses is the constant PlanRefuses, a replay commit that fails is
     ReplayFails. Lean's PolicyReplay covers the op algebra.
   - The push itself, and the remote moving again after the fetch.
   - The sync lock and a second enplace process.
   - A cleanup that throws (rmSync after its retries), and a `git gc
     --prune=now` between the cleanup and the landing, which would remove the
     built commit and make `reset --keep` refuse.
   - HEAD detached by the user during the run: the guard compares the branch
     name as well (221), and the model folds that into "HEAD moved".
*)
EXTENDS Naturals

\* Moves: a local commit carries a follow move, so the rebase is skipped
\* RebaseFails: the rebase in the scratch worktree conflicts
\* PlanRefuses: planReplay returns null (a both-sides conflict or a bad op)
\* ReplayFails: a git command inside applyReplay fails
\* AddFails: `worktree add` fails
\* EditOn: "none", or the file kind the user edits during the run:
\*         "remote" (a file the result changes) or "other"
\* UserCommits: the user commits in the clone at some point during the run
\* CrashAt: "none", or the step after which the process dies
\* Stray: an earlier run left its scratch worktree registered
\* StrayYoung: that worktree is less than ten minutes old
\* Detached: the clone's HEAD is detached when the run starts
CONSTANTS Moves, RebaseFails, PlanRefuses, ReplayFails, AddFails, EditOn, UserCommits, CrashAt, Stray, StrayYoung, Detached

Steps == {"check", "plan", "sweep", "add", "rebase", "replay", "cleanup", "guard", "land"}
Stages == Steps \cup {"landed", "refused", "crashed"}
Terminal == {"landed", "refused", "crashed"}

\* edit: "none", "kept" (the uncommitted edit is on disk) or "lost"
\* head: "orig", "user" (the user's commit) or "built" (the integrated result)
\* late: the user's commit landed inside the guard-to-land window
\* scratch: this run's worktree is registered; stray: an earlier run's is
\* swept: this run's sweep has run
\* outcome: what the run reports
\* over: the result landed while an edit to a file it changes was on disk
VARIABLES pc, built, head, edit, committed, late, scratch, stray, swept, outcome, over
vars == <<pc, built, head, edit, committed, late, scratch, stray, swept, outcome, over>>
user == <<edit, committed, late>>

Init ==
  /\ pc = "check" /\ built = FALSE /\ head = "orig"
  /\ edit = "none" /\ committed = FALSE /\ late = FALSE
  /\ scratch = FALSE /\ stray = Stray /\ swept = FALSE /\ outcome = "none" /\ over = FALSE

Go(s, next) == pc' = IF CrashAt = s THEN "crashed" ELSE next

\* ---- the user, at any point before the run ends ---------------------------
UserEdit ==
  /\ pc \notin Terminal /\ EditOn # "none" /\ edit = "none"
  /\ edit' = "kept"
  /\ UNCHANGED <<pc, built, head, committed, late, scratch, stray, swept, outcome, over>>
UserCommit ==
  /\ pc \notin Terminal /\ UserCommits /\ ~committed
  /\ committed' = TRUE /\ head' = "user" /\ late' = (pc = "land")
  /\ UNCHANGED <<pc, built, edit, scratch, stray, swept, outcome, over>>

\* ---- the run -------------------------------------------------------------
\* repo.ts:205-207: a detached HEAD is refused before anything is planned.
Check ==
  /\ pc = "check"
  /\ IF Detached
     THEN /\ outcome' = "refused" /\ pc' = "refused"
     ELSE /\ Go("check", "plan") /\ UNCHANGED outcome
  /\ UNCHANGED <<built, head, user, scratch, stray, swept, over>>
\* repo.ts:209: planReplay reads only git objects; its verdict is used if the
\* rebase fails.
Plan ==
  /\ pc = "plan" /\ Go("plan", "sweep")
  /\ UNCHANGED <<built, head, user, scratch, stray, swept, outcome, over>>
\* repo.ts:236, 253-271: an old stray worktree is removed, a young one stays.
Sweep ==
  /\ pc = "sweep"
  /\ stray' = (stray /\ StrayYoung) /\ swept' = TRUE /\ Go("sweep", "add")
  /\ UNCHANGED <<built, head, user, scratch, outcome, over>>
\* repo.ts:242-243: a failed `worktree add` returns null before fn runs; the
\* finally still runs, with nothing registered.
Add ==
  /\ pc = "add"
  /\ IF AddFails
     THEN /\ outcome' = "refused" /\ Go("add", "cleanup") /\ UNCHANGED scratch
     ELSE /\ scratch' = TRUE /\ Go("add", IF Moves THEN "replay" ELSE "rebase") /\ UNCHANGED outcome
  /\ UNCHANGED <<built, head, user, stray, swept, over>>
\* repo.ts:212-216
Rebase ==
  /\ pc = "rebase"
  /\ built' = ~RebaseFails
  /\ Go("rebase", IF RebaseFails THEN "replay" ELSE "cleanup")
  /\ UNCHANGED <<head, user, scratch, stray, swept, outcome, over>>
\* repo.ts:218: the planned replay is applied in the scratch worktree, or there
\* is no plan and nothing is built.
Replay ==
  /\ pc = "replay"
  /\ IF PlanRefuses \/ ReplayFails
     THEN /\ outcome' = "refused" /\ Go("replay", "cleanup") /\ UNCHANGED built
     ELSE /\ built' = TRUE /\ Go("replay", "cleanup") /\ UNCHANGED outcome
  /\ UNCHANGED <<head, user, scratch, stray, swept, over>>
\* repo.ts:245-249, then 220: withScratch's finally removes the worktree, and a
\* run that built nothing is refused there.
AfterCleanup == IF outcome = "refused" THEN "refused" ELSE "guard"
Cleanup ==
  /\ pc = "cleanup"
  /\ scratch' = FALSE /\ Go("cleanup", AfterCleanup)
  /\ UNCHANGED <<built, head, user, stray, swept, outcome, over>>
\* repo.ts:221-222: integrateOwnCommits re-reads HEAD and the branch before it
\* lands anything.
Guard ==
  /\ pc = "guard"
  /\ IF head # "orig"
     THEN /\ outcome' = "refused" /\ Go("guard", "refused")
     ELSE /\ Go("guard", "land") /\ UNCHANGED outcome
  /\ UNCHANGED <<built, head, user, scratch, stray, swept, over>>
\* repo.ts:223-224, `reset --keep`: refuses on an uncommitted edit to a file
\* the result changes. A user commit made after the guard is not an
\* uncommitted change, so the reset moves the branch off it.
Land ==
  /\ pc = "land"
  /\ IF edit = "kept" /\ EditOn = "remote"
     THEN /\ outcome' = "refused" /\ UNCHANGED head
     ELSE /\ outcome' = "landed" /\ head' = "built"
  /\ over' = (head' = "built" /\ edit = "kept" /\ EditOn = "remote")
  /\ Go("land", outcome')
  /\ UNCHANGED <<built, user, scratch, stray, swept>>

\* Stutter at a terminal state, so a stopped run is not reported as a deadlock.
Done == /\ pc \in Terminal /\ UNCHANGED vars

Next == Check \/ Plan \/ Sweep \/ Add \/ Rebase \/ Replay \/ Cleanup \/ Guard \/ Land
        \/ UserEdit \/ UserCommit \/ Done

Spec == Init /\ [][Next]_vars
        /\ WF_vars(Check) /\ WF_vars(Plan) /\ WF_vars(Sweep) /\ WF_vars(Add) /\ WF_vars(Rebase)
        /\ WF_vars(Replay) /\ WF_vars(Cleanup) /\ WF_vars(Guard) /\ WF_vars(Land)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages /\ built \in BOOLEAN /\ head \in {"orig", "user", "built"}
  /\ edit \in {"none", "kept", "lost"} /\ committed \in BOOLEAN /\ late \in BOOLEAN
  /\ scratch \in BOOLEAN /\ stray \in BOOLEAN /\ swept \in BOOLEAN
  /\ outcome \in {"none", "landed", "refused"} /\ over \in BOOLEAN
\* EditKept: no step ever discards the user's uncommitted edit.
EditKept == edit # "lost"
\* EditRefusesLanding: a result never lands over an edit to a file it changes.
EditRefusesLanding == ~over
\* UserCommitKept: the branch leaves a user commit only when that commit landed
\* inside the guard-to-land window; the guard catches every earlier one.
UserCommitKept == (committed /\ head # "user") => late
\* LandsBuilt: HEAD reaches the integrated result only once a build finished.
LandsBuilt == head = "built" => built
\* ScratchGone: a run that ended without crashing removed its scratch worktree,
\* and its sweep removed a stray one that was old enough.
ScratchGone == (pc \in {"landed", "refused"} => ~scratch) /\ ((swept /\ ~StrayYoung) => ~stray)
\* YoungStrayKept: the sweep never removes a worktree younger than ten minutes,
\* which may belong to a sync that is still running (repo.ts:266).
YoungStrayKept == (Stray /\ StrayYoung) => stray
\* DetachedLeft: a detached HEAD is never moved, and nothing is built for it.
DetachedLeft == Detached => (head # "built" /\ ~built /\ ~scratch)
\* Reported: a run that reports landed left the clone at the result, unless the
\* user committed on top of it afterwards.
Reported == pc = "landed" => (head = "built" \/ committed)

\* Every run ends: landed, refused or crashed.
Ends == <>(pc \in Terminal)
\* A run with a build and nothing in its way lands.
Clear == EditOn # "remote" /\ ~UserCommits /\ CrashAt = "none" /\ ~AddFails /\ ~Detached
Builds == (~Moves /\ ~RebaseFails) \/ ~(PlanRefuses \/ ReplayFails)
Lands == (Clear /\ Builds) => <>(pc = "landed")

\* ---- reach witnesses ------------------------------------------------------
\* An edit to a file the result does not change survives a landed result.
LandedWithEdit == pc = "landed" /\ edit = "kept"
\* A user commit made before the guard makes the run refuse.
CommitBeforeGuard == pc = "refused" /\ committed /\ ~late /\ built
\* The window the model keeps: a commit after the guard is left to the reflog.
CommitInWindow == pc = "landed" /\ committed /\ late
\* A run killed during the build leaves its scratch worktree for a later sweep.
StrayLeft == pc = "crashed" /\ scratch
\* A run killed after the cleanup leaves none, with the result built but not landed.
CrashedClean == pc = "crashed" /\ ~scratch /\ built /\ head # "built"
\* A young stray worktree is still there when the run has landed.
YoungStrayLeft == pc = "landed" /\ stray
\* A detached HEAD was refused.
DetachedRefused == pc = "refused" /\ Detached
====
