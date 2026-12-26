---- MODULE ResultAggregation ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one sync run's partial stage outcomes composed into one
   command result (src/output.ts Result) and the journal that run appends.

   One run, no threads. A program counter walks the stages in the order runSync
   executes them (pull, capture, commit, render, journal, finish); each native
   destination write is its own step, and the outcome of that write is what the
   effect row and the journal record. A run can also end before it renders: a
   held lock refuses it outright, and an unreadable state file, a stopped
   watcher, or a policy that is unreadable, invalid or edited by hand after the
   commit send it straight to finish. ResultAggregation.matrix lists the TLC
   runs; ResultAggregation.mutations lists the bugs the properties must detect.

   Question: after a run where some native writes succeeded, some failed, and a
   definition conflict or a failed commit may also be outstanding, does the
   result report the work that happened, keep each failed destination's
   before = after truthful, journal each applied row once, retain completed work
   under a later failure, withdraw only the source row of a follow move the
   remote dropped, report a drop only when a remote commit dropped follow along
   with other source settings, render nothing after an early exit, and exit
   with the documented code?

   Sources followed:
     src/output.ts:1-80      Status, Effect (before/after, state applied |
                             planned | unchanged), Rendered (per-destination
                             outcome state applied | unchanged | failed), Result
                             (status, effect, needsYou, plannedExit 0 | 1 | 2)
     src/output.ts:111-117   skippedResult: status refused, nothing in changed,
                             effect or needsYou
     src/output.ts:155-166   exitCode(): conflict 3, refused 2, planned
                             plannedExit ?? 2, else needsYou.length ? 1 : 0
     src/sync.ts:46-47       Stage and StageState ("done" | "not_run" | "failed")
     src/sync.ts:92-102      RenderOutcome: what one destination's write did
     src/sync.ts:104-108     STAGES, DEDUPED = {definition_conflict,
                             managed_field_changed}
     src/sync.ts:120-126     emptyResult: an empty effect, every stage not_run
     src/sync.ts:311-312     a held lock returns skippedResult("sync_busy")
     src/sync.ts:337-348     stage(): a stage marked done, and a stage failure
                             that pushes a need and leaves earlier rows alone
     src/sync.ts:353-366     the early exits before any write: watcher_stopped
                             (353, 366) and state_unreadable (359-360)
     src/sync.ts:519-520     intake: a followed source's pin move is a change
                             and an applied row of layer "source"
     src/sync.ts:586-587     capture: its changes and effect rows
     src/sync.ts:633-639     the commit stage, or policy_invalid in its place
     src/sync.ts:640-681     after a push that integrated the remote: the
                             source_follow_dropped needs (645), the early exits
                             policy_unreadable (650-651) and policy_invalid
                             (666-667), and the withdrawal of the change and
                             the source row of each dropped move (677-681)
     src/sync.ts:690,692     the early exits policy_changed_during_sync and
                             watcher_stopped, before the render
     src/sync.ts:709-720     the render stage and unit(): a thrown render adds
                             a need and a failed outcome, and goes on
     src/sync.ts:961-974     the render needs join the result; renderClean
     src/render/mcp.ts:894,916  applyMcp(): report() pushes a change plus an
                             applied outcome; fail() pushes only a failed outcome
     src/sync.ts:1284-1325   finish(): appendJournal over effect rows whose state
                             is not "unchanged" (1291-1297), then status =
                             conflict if a DEDUPED need exists, else applied if
                             changed is non-empty, else no_change (1318)
     src/commands/change.ts:328-401  apply(): writes the policy, marks those rows
                             applied, then commitAndRender
     src/commands/change.ts:403-435  refineConfig(): a destination the renderers
                             reported failed keeps before = after and stays
                             unchanged
     src/commands/change.ts:437-486  pushFailed()/commitAndRender(): a failed
                             commit or push adds a need and leaves the applied
                             rows in place; a rendered conflict sets
                             status = conflict (482)
     src/commands/change.ts:489-505  restartNotes(): an applied config row for an
                             agent that does not reload live adds restart_required
     src/status.ts:114-360   status is read-only: every observation row uses
                             before = after and state unchanged
     src/status.ts:384,511   sync --dry-run: status planned, and plannedExit 1
                             when the plan has a needs-you, else 0
     src/journal.ts:9-35     JournalEvent and appendJournal(events)
     docs/cli.md:143-163     five output sections, exit codes 0/1/2/3, exit 2
                             for a refusal, a plan waiting for --yes, and a sync
                             skipped because another sync holds the lock
     src/sources/catalog.ts:109-131  droppedFollows: reports
                             source_follow_dropped only when a remote commit
                             dropped follow along with other source settings; a
                             deliberate stop (--no-follow, --to) and a move
                             that lost a race to another device's pin are quiet
     tests/sources/follow-replay.test.ts:180  a follow move another device
                             dropped is reported as source_follow_dropped

   Assumptions:
     - The run reaches its stages in one fixed order. Concurrent runs are
       excluded by the sync lock, so no interleaving is modelled.
     - A thrown stage does not abort the run: stage() and commitAndRender record
       a need and keep going (src/sync.ts:343-346,
       src/commands/change.ts:459-469). Only the native write and the commit
       have a failure branch here, and the model has no "failed" stage state.
     - A run ends early at one of two points, picked by EarlyAt: before the pull
       ("start": state_unreadable, or a watcher stopped at 353) or after the
       commit ("commit": policy_unreadable, policy_invalid,
       policy_changed_during_sync, or a watcher stopped at 692). EarlyNeed says
       whether that exit records a need; a stopped watcher records none. Every
       early exit goes through finish(), so the journal and the status rule
       still run.
     - A destination whose native state already equals Want needs no write: it is
       reported unchanged with no journal event.
     - Destinations are interchangeable. The model has no item, agent or scope
       identity, so one row stands for one destination's whole effect. Besides
       them the result holds at most one source row (a follow move, Follow) and
       one captured row (Captures), both made before the commit.
     - The journal records the destination of each applied row. Production
       records item, agent and scope per effect row (src/sync.ts:1292-1295); the
       model keeps only the part a duplicate append or an applied-on-failure bug
       shows up in.
     - An outstanding definition conflict exists for the whole run or not at all
       (Conflict), and the run learns of it in capture. A run that ends before
       capture never sees it. The model does not say which field conflicts, and
       does not model DEDUPED's second code, managed_field_changed.
     - PlannedExit is Result.plannedExit: 0, 1 or 2. `sync --dry-run` sets 0, or
       1 when its plan has a needs-you (src/status.ts:511); a change command's
       plan that waits for --yes leaves it unset and exits 2
       (src/output.ts:162).
     - The run's status starts at "pending" and only Finish and the lock refusal
       set it, so the exit code function is checked on every state, including
       before it is decided. The only "refused" a sync produces is the held lock
       (LockHeld); a command's pre-write refusal returns before any stage runs.
     - appendJournal succeeds. When it is blocked or throws, finish() marks the
       journal stage failed and records a need (src/sync.ts:1298-1303); the model
       has no failed stage and checks JournalOnce for the successful append.
     - RestartNote records restart_required before Finish; change.ts:489-505
       records it after the inner sync set status. The exit code is the same,
       because the status rule reads conflicts and rows, not restart needs.

   Not modelled:
     - Failed stage states, the "sync" journal event and its reason code.
     - A destination whose failed write was partly done. A failed Claude
       destination is reported before = after "unchanged" even when its
       `claude mcp remove` had already succeeded; FailedKeepsBefore assumes a
       failed write changed nothing.
*)
EXTENDS Naturals, Sequences, FiniteSets

\* Destinations: the native config destinations written this run, e.g. {d1, d2}
\* FailAt: the destinations whose native write fails
\* Want: the native state every destination wants, "enabled" in every run
\* Mode: "run" writes native config, "dryrun" only plans
\* Conflict: TRUE when capture holds an outstanding definition conflict
\* Enabled0: destinations already at Want when the run starts
\* PlannedExit: what a plan exits with (Result.plannedExit: 0, 1 or 2)
\* LockHeld: another sync holds the lock, so this one is skipped
\* EarlyAt: "none", or where the run ends early: "start" or "commit"
\* EarlyNeed: that early exit records a need
\* Follow: intake followed a source and recorded a source row
\* FollowDropped: whether the commit's push integrated a remote that dropped
\*   that move: "none", a "reported" drop (remote dropped follow along with
\*   other source settings), or a "quiet" drop (deliberate --no-follow/--to
\*   stop, or a move that lost a race to another device's pin)
\* Captures: capture recorded a row of its own
CONSTANTS Destinations, FailAt, Want, Mode, Conflict, Enabled0, PlannedExit,
          LockHeld, EarlyAt, EarlyNeed, Follow, FollowDropped, Captures

ASSUME PlannedExit \in {0, 1, 2}
ASSUME FollowDropped \in {"none", "reported", "quiet"}

VARIABLES native, attempt, row, journal, needs, stage, status, exit, pc,
          srcRow, capRow, extraJ, ended

vars == <<native, attempt, row, journal, needs, stage, status, exit, pc,
          srcRow, capRow, extraJ, ended>>
\* the rows that are not a destination's, and whether the run ended early
extras == <<srcRow, capRow, extraJ, ended>>

Dryrun == Mode = "dryrun"

StageNames == {"pull", "render", "commit", "journal"}
NeedNames == {"failed", "conflict", "restart", "uncommitted", "early", "follow_dropped"}
RowStates == {"none", "applied", "unchanged", "failed", "planned"}
ExtraRows == {"source", "captured"}
NativeStates == {"absent", "enabled"}
AttemptStates == {"none", "ok", "fail"}
StatusNames == {"pending", "applied", "planned", "no_change", "conflict", "refused"}
Phases == {"pull", "capture", "commit", "render", "journal", "finish", "done"}

\* Each destination's native state before the run.
Start == [d \in Destinations |-> IF d \in Enabled0 THEN "enabled" ELSE "absent"]

AppliedRows == {d \in Destinations : row[d] = "applied"}
Journaled == {journal[i] : i \in 1..Len(journal)}
\* The source and captured rows that are in the result as applied.
AppliedExtras == {x \in ExtraRows : (x = "source" /\ srcRow = "applied") \/ (x = "captured" /\ capRow = "applied")}
MarkDone(s) == [stage EXCEPT ![s] = "done"]
EarlyNeeds == IF EarlyNeed THEN {"early"} ELSE {}

\* src/output.ts:155-166: the exit code of a result.
ExitFor(st, nd, pe) == CASE st = "conflict" -> 3
                          [] st = "refused" -> 2
                          [] st = "planned" -> pe
                          [] OTHER -> IF nd = {} THEN 0 ELSE 1

Init == /\ native = Start
        /\ attempt = [d \in Destinations |-> "none"]
        /\ row = [d \in Destinations |-> "none"]
        /\ journal = <<>>
        /\ needs = {}
        /\ stage = [s \in StageNames |-> "not_run"]
        /\ status = "pending"
        /\ exit = 0
        /\ pc = "pull"
        /\ srcRow = "none"
        /\ capRow = "none"
        /\ extraJ = {}
        /\ ended = FALSE

\* Another sync holds the lock: skippedResult, before runSync starts
\* (src/sync.ts:311-312, src/output.ts:111-117). Nothing is checked, changed
\* or journaled.
Skipped == /\ pc = "pull"
           /\ LockHeld /\ ~Dryrun
           /\ status' = "refused"
           /\ exit' = ExitFor("refused", needs, PlannedExit)
           /\ pc' = "done"
           /\ UNCHANGED <<native, attempt, row, journal, needs, stage, extras>>

\* The run ends before its pull: state_unreadable or a stopped watcher
\* (src/sync.ts:353-361). finish() still journals and sets the status.
EarlyStart == /\ pc = "pull"
              /\ ~LockHeld /\ ~Dryrun /\ EarlyAt = "start"
              /\ needs' = needs \cup EarlyNeeds
              /\ exit' = ExitFor(status, needs', PlannedExit)
              /\ ended' = TRUE
              /\ pc' = "journal"
              /\ UNCHANGED <<native, attempt, row, journal, stage, status, srcRow, capRow, extraJ>>

\* The pull stage. A dry run plans from the local policy and runs no stage.
Pull == /\ pc = "pull"
        /\ Dryrun \/ (~LockHeld /\ EarlyAt # "start")
        /\ pc' = "capture"
        /\ stage' = IF Dryrun THEN stage ELSE MarkDone("pull")
        /\ UNCHANGED <<native, attempt, row, journal, needs, status, exit, extras>>

\* Intake and capture, before the commit. A followed source's pin move is an
\* applied source row (src/sync.ts:519-520), capture's own changes are rows
\* too (586-587), and capture found an outstanding definition conflict, which
\* finish() turns into status conflict (1318 with DEDUPED).
Capture == /\ pc = "capture"
           /\ pc' = "commit"
           /\ needs' = IF Conflict /\ ~Dryrun THEN needs \cup {"conflict"} ELSE needs
           /\ srcRow' = IF Follow /\ ~Dryrun THEN "applied" ELSE srcRow
           /\ capRow' = IF Captures /\ ~Dryrun THEN "applied" ELSE capRow
           /\ exit' = ExitFor(status, needs', PlannedExit)
           /\ UNCHANGED <<native, attempt, row, journal, stage, status, extraJ, ended>>

\* A push that integrated the remote found the follow move gone from the
\* policy: that move's change and source row are withdrawn (src/sync.ts:677-681)
\* and no other row is touched. source_follow_dropped is reported (645) only
\* when a remote commit dropped follow along with other source settings, not
\* for a deliberate stop or a move that lost a race to another device's pin
\* (src/sources/catalog.ts:109-131).
Withdraws == FollowDropped # "none" /\ srcRow = "applied"
DroppedNeeds == IF Withdraws /\ FollowDropped = "reported" THEN {"follow_dropped"} ELSE {}
\* The exits after the commit: policy_unreadable, policy_invalid,
\* policy_changed_during_sync or a stopped watcher (src/sync.ts:650-651,
\* 666-667, 690, 692). The render does not run.
EndsAtCommit == EarlyAt = "commit" /\ ~Dryrun
AfterCommit == IF EndsAtCommit THEN "journal" ELSE "render"
CommitNeeds == IF EndsAtCommit THEN EarlyNeeds ELSE {}

\* The commit either lands (stage done) or leaves the edits uncommitted, which
\* adds a need and keeps every row already applied
\* (src/sync.ts:626-639, src/commands/change.ts:437-469).
Commit == /\ pc = "commit"
          /\ pc' = AfterCommit
          /\ ended' = EndsAtCommit
          /\ \/ /\ ~Dryrun /\ stage' = MarkDone("commit")
                /\ needs' = needs \cup DroppedNeeds \cup CommitNeeds
                /\ srcRow' = IF Withdraws THEN "withdrawn" ELSE srcRow
                /\ capRow' = capRow
             \/ /\ ~Dryrun /\ needs' = needs \cup {"uncommitted"} \cup CommitNeeds
                /\ UNCHANGED <<stage, srcRow, capRow>>
             \/ /\ Dryrun /\ UNCHANGED <<stage, needs, srcRow, capRow>>
          /\ exit' = ExitFor(status, needs', PlannedExit)
          /\ UNCHANGED <<native, attempt, row, journal, status, extraJ>>

\* One destination's native write (src/sync.ts:709-959, src/render/mcp.ts:894,916).
\* A write that is not needed reports unchanged; a write that throws reports
\* failed and leaves the file as it was; a write that lands reports applied.
Write(d) == /\ pc = "render"
            /\ ~Dryrun
            /\ row[d] = "none"
            /\ \/ /\ native[d] = Want
                  /\ row' = [row EXCEPT ![d] = "unchanged"]
                  /\ attempt' = [attempt EXCEPT ![d] = "ok"]
                  /\ UNCHANGED <<native, needs>>
               \/ /\ native[d] # Want
                  /\ d \in FailAt
                  /\ row' = [row EXCEPT ![d] = "failed"]
                  /\ attempt' = [attempt EXCEPT ![d] = "fail"]
                  /\ needs' = needs \cup {"failed"}
                  /\ UNCHANGED native
               \/ /\ native[d] # Want
                  /\ d \notin FailAt
                  /\ row' = [row EXCEPT ![d] = "applied"]
                  /\ attempt' = [attempt EXCEPT ![d] = "ok"]
                  /\ native' = [native EXCEPT ![d] = Want]
                  /\ UNCHANGED needs
            /\ exit' = ExitFor(status, needs', PlannedExit)
            /\ UNCHANGED <<journal, stage, status, pc, extras>>

\* A dry run plans a row per destination and writes nothing (src/status.ts:384-512).
DryRun(d) == /\ pc = "render"
             /\ Dryrun
             /\ row[d] = "none"
             /\ row' = [row EXCEPT ![d] = "planned"]
             /\ UNCHANGED <<native, attempt, journal, needs, stage, status, exit, pc, extras>>

\* The render loop is over: every destination has a row.
RenderDone == /\ pc = "render"
              /\ \A d \in Destinations : row[d] # "none"
              /\ pc' = IF Dryrun THEN "finish" ELSE "journal"
              /\ stage' = IF Dryrun THEN stage ELSE MarkDone("render")
              /\ UNCHANGED <<native, attempt, row, journal, needs, status, exit, extras>>

\* An agent that does not reload live needs a restart before an applied config
\* row is visible (src/commands/change.ts:489-505).
RestartNote == /\ pc = "journal"
               /\ AppliedRows # {}
               /\ "restart" \notin needs
               /\ needs' = needs \cup {"restart"}
               /\ exit' = ExitFor(status, needs', PlannedExit)
               /\ UNCHANGED <<native, attempt, row, journal, stage, status, pc, extras>>

\* One journal event for one applied row (src/sync.ts:1291-1295).
Journal(d) == /\ pc = "journal"
              /\ row[d] = "applied"
              /\ d \notin Journaled
              /\ journal' = Append(journal, d)
              /\ UNCHANGED <<native, attempt, row, needs, stage, status, exit, pc, extras>>

\* The same for the source row and the captured row. A withdrawn source row
\* is no longer in out.effect, so it gets no event.
JournalExtra(x) == /\ pc = "journal"
                   /\ x \in AppliedExtras
                   /\ x \notin extraJ
                   /\ extraJ' = extraJ \cup {x}
                   /\ UNCHANGED <<native, attempt, row, journal, needs, stage, status, exit, pc, srcRow, capRow, ended>>

JournalDone == /\ pc = "journal"
               /\ AppliedRows \subseteq Journaled
               /\ AppliedExtras \subseteq extraJ
               /\ pc' = "finish"
               /\ stage' = MarkDone("journal")
               /\ UNCHANGED <<native, attempt, row, journal, needs, status, exit, extras>>

\* finish() (src/sync.ts:1318): a conflict need wins, then anything left in
\* changed, then nothing to do. A withdrawn follow move is not in changed.
Changed == AppliedRows # {} \/ AppliedExtras # {}
Outcome == IF "conflict" \in needs THEN "conflict"
           ELSE IF Changed THEN "applied"
           ELSE "no_change"

ResultStatus == IF Dryrun THEN "planned" ELSE Outcome

Finish == /\ pc = "finish"
          /\ pc' = "done"
          /\ status' = ResultStatus
          /\ exit' = ExitFor(status', needs, PlannedExit)
          /\ UNCHANGED <<native, attempt, row, journal, needs, stage>>
          /\ UNCHANGED extras

\* Stutter at the end so that a finished run is not a deadlock.
Done == /\ pc = "done" /\ UNCHANGED vars

Next == \/ Skipped \/ EarlyStart \/ Pull \/ Capture \/ Commit \/ RenderDone \/ RestartNote
        \/ JournalDone \/ Finish \/ Done
        \/ \E d \in Destinations : Write(d) \/ DryRun(d) \/ Journal(d)
        \/ \E x \in ExtraRows : JournalExtra(x)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* T1: every variable keeps its declared domain.                           *)
(***************************************************************************)
TypeOK == /\ native \in [Destinations -> NativeStates]
          /\ attempt \in [Destinations -> AttemptStates]
          /\ row \in [Destinations -> RowStates]
          /\ journal \in Seq(Destinations)
          /\ needs \subseteq NeedNames
          /\ stage \in [StageNames -> {"done", "not_run"}]
          /\ status \in StatusNames
          /\ exit \in 0..3
          /\ pc \in Phases
          /\ srcRow \in {"none", "applied", "withdrawn"}
          /\ capRow \in {"none", "applied"}
          /\ extraJ \subseteq ExtraRows
          /\ ended \in BOOLEAN

(***************************************************************************)
(* T2: an applied row means a write landed, the destination now holds what  *)
(* it wants, and its state before the run differed from Want. A destination *)
(* that already matched needs no write and is never reported applied.       *)
(***************************************************************************)
AppliedNeedsWrite == \A d \in Destinations :
  row[d] = "applied" => attempt[d] = "ok" /\ native[d] = Want /\ Start[d] # Want

(***************************************************************************)
(* T3: a failed row reports the state the destination had before the run,  *)
(* so before = after is truthful.                                          *)
(***************************************************************************)
FailedKeepsBefore == \A d \in Destinations :
  row[d] = "failed" => attempt[d] = "fail" /\ native[d] = Start[d]

(***************************************************************************)
(* T4: the journal holds exactly one event per applied row and none for a  *)
(* row that is not applied.                                                *)
(***************************************************************************)
JournalOnce == /\ \A i \in 1..Len(journal) : row[journal[i]] = "applied"
               /\ \A i, j \in 1..Len(journal) : i # j => journal[i] # journal[j]
               /\ extraJ \subseteq AppliedExtras
               /\ (stage["journal"] = "done" =>
                     /\ Len(journal) = Cardinality(AppliedRows)
                     /\ \A d \in AppliedRows : d \in Journaled
                     /\ extraJ = AppliedExtras)

(***************************************************************************)
(* T5: conflict wins. status conflict means exit 3, a run that reached      *)
(* capture with an outstanding conflict ends in conflict however much else *)
(* was applied and wherever it stopped afterwards, and exit 3 is never     *)
(* downgraded later. A run refused at the lock or ended before its pull    *)
(* never looked, so it reports no conflict.                                *)
(***************************************************************************)
Looked == stage["pull"] = "done"
ConflictPrecedence ==
  /\ [](status = "conflict" => exit = 3)
  /\ []((~Dryrun /\ Conflict /\ pc = "done" /\ Looked) => status = "conflict")
  /\ [](exit = 3 => [](exit = 3))

(***************************************************************************)
(* T6: work that completed stays completed. No later step, including a     *)
(* conflict, a failed commit or the withdrawal of a dropped follow move,   *)
(* takes an applied config row or the captured row away. The one row a run *)
(* may take back is the source row of a follow move the remote dropped     *)
(* (src/sync.ts:677-681, commit c6c21e9); T9 covers that row.              *)
(***************************************************************************)
CompletedWorkRetained ==
  /\ \A d \in Destinations : [](row[d] = "applied" => [](row[d] = "applied"))
  /\ [](capRow = "applied" => [](capRow = "applied"))

(***************************************************************************)
(* T9: a source row is withdrawn only for a follow move the remote dropped, *)
(* together with its report when the drop is a reported one, and it is not *)
(* journaled as applied.                                                  *)
(***************************************************************************)
WithdrawnReported == srcRow = "withdrawn" =>
  /\ FollowDropped # "none"
  /\ FollowDropped = "reported" => "follow_dropped" \in needs
  /\ "source" \notin extraJ

(***************************************************************************)
(* T10: a run that ended early rendered nothing: no destination has a row, *)
(* no native config changed and the render stage did not run.              *)
(***************************************************************************)
EarlyRendersNothing == ended =>
  /\ \A d \in Destinations : row[d] = "none"
  /\ native = Start
  /\ stage["render"] = "not_run"

(***************************************************************************)
(* T11: a sync skipped at the lock did nothing at all and exits 2.         *)
(***************************************************************************)
RefusedDoesNothing == status = "refused" =>
  /\ native = Start /\ Len(journal) = 0 /\ extraJ = {} /\ needs = {}
  /\ \A s \in StageNames : stage[s] = "not_run"
  /\ exit = 2

(***************************************************************************)
(* T7: the exit code is the documented function of the result.             *)
(***************************************************************************)
ExitAgrees == exit = ExitFor(status, needs, PlannedExit)

(***************************************************************************)
(* T8: a dry run is read-only. Native config never changes and no event is *)
(* journaled.                                                             *)
(***************************************************************************)
ReadOnlyNoMutation == Dryrun => native = Start /\ Len(journal) = 0 /\ extraJ = {}

(***************************************************************************)
(* Reach predicates: the states the properties above are about.            *)
(***************************************************************************)
ReachPartialOutcome ==
  \E d, e \in Destinations : d # e /\ row[d] = "applied" /\ row[e] = "failed"

ReachConflictKept == status = "conflict" /\ AppliedRows # {}

ReachPlanned == Dryrun /\ (\E d \in Destinations : row[d] = "planned") /\ Len(journal) = 0
\* a plan that exits 1: sync --dry-run with a needs-you in its plan
ReachPlannedOne == status = "planned" /\ exit = 1
\* a run that ended after its commit still reports and journals what it captured
ReachEarlyKept == ended /\ pc = "done" /\ status = "applied" /\ "captured" \in extraJ /\ exit = 1
\* a run that ended before its pull with nothing to report
ReachEarlyQuiet == ended /\ pc = "done" /\ status = "no_change" /\ exit = 0
\* a dropped follow move was withdrawn while a captured row stayed
ReachWithdrawn == srcRow = "withdrawn" /\ capRow = "applied" /\ pc = "done"
\* a quiet drop (deliberate stop or lost race) withdrew the move with no need
ReachWithdrawnQuiet == srcRow = "withdrawn" /\ "follow_dropped" \notin needs /\ pc = "done"
\* a sync skipped at the lock
ReachRefused == status = "refused" /\ pc = "done"
====
