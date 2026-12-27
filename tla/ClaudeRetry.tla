---- MODULE ClaudeRetry ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one Claude MCP surface (claude:user) holding one entry per
   name in Names, across repeated serialized syncs. A sync may skip capture
   (hold), it captures the native surface, plans a reconcile and runs the
   claude CLI (remove, add-json), whose calls may fail for a bounded number of
   calls. Environment events change the surface between runs: the user removes
   an entry they no longer want, claude puts an entry enplace owns back on the
   surface, and the user adds an entry by hand under a name the policy turns
   off. The question is whether an absence enplace caused (a remove whose add
   failed, or a remove that failed after it had deleted the entry) is ever
   captured as the user's removal, and whether a genuine user removal is
   recorded, on this device only, rather than swallowed or written into the
   shared policy.

   A CLI call can also throw (a timeout or a spawn error that is not ENOENT).
   runClaudeMcp catches the throw per call and treats it as a failed call: the
   name goes into res.failed, into res.pendingAdd too when this run had already
   removed the entry, and the loop goes on. The outcome of the earlier calls
   therefore always reaches the persist step, markers included.

   A pre-add remove that fails or throws may still have deleted the entry from
   ~/.claude.json: a timeout can fire after the CLI wrote. runClaudeMcp cannot
   tell, so applyMcp reads the file again after the CLI calls and marks each
   such name that is gone. The model lets every failed or thrown pre-add remove
   take either outcome, and Persist does the second read. Throws are counted
   apart from failures (ThrowBudget) so a run can hold one of each.

   Sources followed:
     src/sync.ts:311-312          the lock: a racing sync returns sync_busy and
                                  changes nothing
     src/sync.ts:357              `restore` clears the removal records it names
                                  before anything else runs
     src/sync.ts:566-590          the capture stage: runs on a draft state
                                  (567) and lands its ownership, marker and
                                  removal-record writes only when the stage
                                  completes (584-585); a refused capture (579)
                                  leaves the previous ones in place
     src/sync.ts:335,589          captured = a completed capture stage
     src/sync.ts:866,877          planMcp/applyMcp with hold = !captured
     src/sync.ts:712-719          unit(): a thrown apply is reported as
                                  render_failed and the run goes on
     src/capture.ts:277           a removal record is kept only while the name
                                  is off the surface and the policy still gives
                                  it
     src/capture.ts:357-358       pendingAddAt is read, then markers for names
                                  back on the surface are dropped; the loop
                                  below still tests the pre-prune list
     src/capture.ts:359-373       the removal loop: an owned name absent from
                                  the surface, not in that marker list and not
                                  ignored (360) loses its ownership (362) and,
                                  when the policy still gives it (364), gains a
                                  removal record for this location (366, 373)
                                  and a removed_locally note. enplace.toml is
                                  not edited
     src/capture.ts:381           setOwned after the surface loop
     src/surfaces.ts:44-58        ownership encoding mcp:<location>#<name>,
                                  ownedAt/setOwned
     src/surfaces.ts:82-93        pending markers mcppending:<location>:<name>
     src/surfaces.ts:95-117       removal records mcpremoved:<location>:<name>,
                                  and clearRemoved
     src/render/mcp.ts:157-198    reconcile; the hold branch (177-179) skips an
                                  owned absence only while it carries no marker
     src/render/mcp.ts:256-260    ownedFor: an ignored name's ownership is left
                                  out, so reconcile neither rewrites nor
                                  removes it
     src/render/mcp.ts:264-265    stripOf: entries present, not wanted here and
                                  not owned
     src/render/mcp.ts:275-281    preview: ownedFor + claudeCurrent, with
                                  pendingAddAt passed as reconcile's retry list
     src/render/mcp.ts:423-426    an ignored name is never desired
     src/render/mcp.ts:645-680    the strip list: unowned entries the policy
                                  turns off here, planned only when capture ran
                                  (647)
     src/render/mcp.ts:694-701    a name with a removal record is taken out of
                                  what the location wants
     src/render/mcp.ts:846-852    plan is quiet only when no marker remains, so
                                  a marker always produces an apply
     src/render/mcp.ts:967-1004   the Claude apply path: current (968),
                                  reconcile (969), runClaudeMcp with r.remove
                                  plus the strip entries (970-972), keep() on
                                  missing/failed/collide (974-983), pending =
                                  state markers kept only for names absent from
                                  current, plus res.pendingAdd (989), plus
                                  the suspects a second read of ~/.claude.json
                                  no longer finds (990-999), minus success,
                                  collide and undemanded names (1000), then
                                  setPendingAdd and setOwned (1001-1002)
     src/render/mcp.ts:1093-1104  the finally saves the state as it stands
     src/agents/claude.ts:60-68   claudeCurrent: an unreadable file, or ENOENT
                                  with nothing owned, falls back to what
                                  enplace owns, so an absent file reads as an
                                  absent entry
     src/agents/claude.ts:97-100  threw: a thrown call sets missing for ENOENT
                                  and otherwise adds the name to failed; it
                                  never leaves the function
     src/agents/claude.ts:101-108 the remove loop for names the policy drops
                                  and for strip entries; a throw is caught per
                                  name (105-107)
     src/agents/claude.ts:109-139 for each r.set name: the present-check remove
                                  (111-122, a throw caught at 118-121), then
                                  add-json (123-138, a throw caught at
                                  135-138); a marker is reported only when that
                                  remove succeeded (133, 137), so a remove that
                                  fails or throws reports none, and applyMcp's
                                  second read decides; a fresh add failure
                                  strands nothing
     src/exec.ts:66-76            a timeout or a spawn error rejects
     src/exec.ts:83               commandMissing: a thrown ENOENT is the same
                                  absent-entry outcome as a non-zero exit

   Hash classes: "v1" is the definition enplace owns, "v2" the definition
   enplace.toml asks for, "none" no entry. The model stores classes, not
   hashes, because every comparison in the code is equality. A present entry
   is the one enplace owns or a hand-added one the policy turns off: a foreign
   definition under a name the policy gives (a hand edit) is a reconcile
   conflict, not a state this protocol reaches.

   Variables:
     pc        the running sync's stage: idle, capture, plan, render,
               cliRemove, cliAdd, persist
     cur       the name a CLI call is running for
     todo      the names reconcile put in r.set, still to do this run
     removals  the names in r.remove and the strip list, still to do this run
     removed   names this run's present-check remove took off the surface
     suspects  names whose present-check remove failed or threw in the current
               or last run (mcp.ts:991): the entry may be gone all the same
     hold      this run skipped capture (!captured)
     holds     held runs the environment may still take
     native    hashes(servers) of the surface at the apply read
     owned     ownedAt(state, loc): the mcp:<loc>#<name> entries
     pending   pendingAddAt(state, loc): the mcppending:<loc>:<name> keys
     removedHere  removedAt(state, loc): the mcpremoved:<loc>:<name> keys
     nextOwn   own = { ...r.own } before setOwned (mcp.ts:973-1002)
     nextPending  the marker set built at mcp.ts:989, before the second read
     heldNames  the names reconcile put in r.held (mcp.ts:177-179), which the
               plan reports as removal_pending
     policy    given (the shared policy gives the name here with definition v2)
               or dropped (it no longer does, so reconcile removes the entry)
     budget    CLI calls that still exit non-zero
     throws    CLI calls that still throw
     restores, handAdds  `restore` runs and hand adds the environment may
               still make
     staleSince[n]  claude put n back on the surface since the last run and no
               run has read the surface since
     reappearedAt[n]  n came back on the surface after a strand (history only)
     userRemoved[n]  the user removed n from the surface (history only; a
               restore withdraws it)
     userDropped[n]  the user took n out of the policy (history only)
     heldStrip  a run that skipped capture removed an unowned entry (history
               only)

   Assumptions:
   - One runner. withLock (src/repo.ts:892) is held across every stage, and a
     racing sync takes the busy path without reading or writing state
     (src/sync.ts:311-312), so no step of one run interleaves with another.
     Each stage is one atomic step; each claude CLI call is one step, and the
     call returning is the wait. Nothing wakes a blocked thread, so this spec
     has no condition-variable wait and no lost wakeup to encode.
   - The CLI loops keep their shipped order: the removals first
     (claude.ts:101-108), then for each r.set name the present-check remove and
     the add (109-139). Each call is one step, so the order only decides which
     call spends the shared failure budget.
   - The second read of ~/.claude.json succeeds. When it throws, the code keeps
     the markers as runClaudeMcp reported them (mcp.ts:996-998), so an entry
     deleted by a failed remove stays unmarked.
   - A failed or thrown remove of a name the location no longer wants
     (RemoveDropped) left the surface unchanged. The code does not guarantee
     this, and the second read covers r.set only (mcp.ts:991). The next capture
     drops the ownership and records nothing, because the policy does not give
     the name. If the policy gives the name again before that capture, the
     absence is recorded as the user's removal. Drop is permanent here, so no
     run covers that.
   - A failed or thrown add-json left the surface unchanged. An add that wrote
     before it failed leaves the wanted definition on the surface, which the
     next run reads as present, so it strands no absence.
   - Every execution contains at most FailBudget failed CLI calls, at most
     ThrowBudget thrown ones and at most HoldBudget held runs (capture
     skipped). All are finite, so no liveness claim covers an environment that
     fails a call or skips capture forever. A held run is what a non-writable
     pull state, a refused capture or a failed lookup produces
     (src/sync.ts:579-589).
   - A user removal is attributable only while no marker covers the name and
     the policy still wants it here: UserRemove needs Desired and ~pending. A
     removal made while a stale marker still covers a present entry is the
     residual gap listed below. A removal of a name the policy no longer gives
     needs no record and is not modelled as a user removal.
   - A user removal stands until `enplace restore` withdraws it (Restore),
     which clears the record and with it the model's memory of the removal.
     The model has no hand re-add of a removed entry, which would end the
     record the same way (capture.ts:277). Reappear covers claude putting back
     the entry enplace owns.
   - Init starts each name either owned and present as v1 (n in OwnedAtStart)
     or absent and unowned, the two states a device can be in before a sync.
   - A native entry returns on its own (Reappear): claude rewrites
     ~/.claude.json while sessions run, so a hand or session add can put back
     the definition enplace owns. It only happens between runs, and only for
     an owned absence that carries a marker.
   - Drop (the user deletes the definition or narrows the entry that gives it)
     is an environment step between runs and is permanent. A drop of a name
     with a removal record ends the record at the next capture.
   - Ignored is policy.agents.claude.mcp.ignore: names the user manages in
     Claude themselves. It is fixed for the run.
   - HandAdd puts an entry on the surface under a name the policy has dropped,
     which capture does not take over (a definition that differs or cannot be
     captured). It stands for every unowned entry the strip list may hold.
   - Fairness: weak fairness on every runner step (sync start, capture, plan,
     each CLI call, persist). The environment steps (StartHeld, Drop,
     Reappear, UserRemove, Restore, HandAdd) have no fairness. The hold budget
     is finite, so WF(StartCapture) does not have to claim the environment
     stops holding.

   Not modelled:
   - a removal made inside the reappearance window, before any run reads the
     surface: the marker still covers the name, so capture skips it (no
     record) and the retry installs v2 over the absence. Shipped reachable (a
     stranded entry, claude puts it back, the user deletes it again, and the
     next sync is the first to read the surface). No variant of the protocol
     can tell it from enplace's own pending add, so it is a gap, not a property
     violation.
   - capture's give/adopt and conflict paths (capture.ts:278-355), so a foreign
     entry under a name the policy gives never reaches render and reconcile's
     collide, hand and stuck branches stay unreachable.
   - an add-json that answers "already exists" (claude.ts:130, collide).
   - the credential-missing keep path (mcp.ts:703 on): it moves a present
     entry out of a.desired into a.hold and clears that name's marker at
     mcp.ts:1000. It needs the entry present, so no owned absence is involved.
   - needs-you rows, journal entries and reported effects. A failed call is
     visible only as the entry staying absent or old, which is what the
     mcp_failed row reports.
   - multiple surfaces and the per-checkout claude:local:<cwd> rows: one
     location is enough for the ownership/marker protocol, and the encoding is
     the same for every location. A deleted checkout's location is forgotten
     whole (mcp.ts:576-589), records included.
*)
EXTENDS Naturals, FiniteSets

\* Names: the server names defined by the policy, e.g. {s1} or {s1, s2}
\* FailBudget: CLI calls that may fail before the environment stops failing
\* ThrowBudget: CLI calls that may throw
\* HoldBudget: runs that may skip capture (hold = !captured) before a writable
\*   sync does capture
\* OwnedAtStart: names present and owned as v1 in the initial state
\* Ignored: names in the agent's mcp.ignore list
\* RestoreBudget: `enplace restore` runs the user may make
\* HandAddBudget: hand adds under a dropped name the user may make
CONSTANTS Names, FailBudget, ThrowBudget, HoldBudget, OwnedAtStart, Ignored,
          RestoreBudget, HandAddBudget

NoName == "__no-cli-call__"
Values == {"none", "v1", "v2"}
Stages == {"idle", "capture", "plan", "render", "cliRemove", "cliAdd", "persist"}
Policies == {"given", "dropped"}

VARIABLES pc, cur, todo, removals, removed, suspects, hold, holds, native, owned,
          pending, removedHere, nextOwn, nextPending, heldNames, policy, budget, throws,
          restores, handAdds, staleSince, reappearedAt, userRemoved,
          userDropped, heldStrip

run == <<pc, cur, todo, removals, removed, suspects, hold, holds>>
work == <<nextOwn, nextPending, heldNames>>
\* what a sync reads and writes on the device and in the policy
disk == <<native, owned, pending, removedHere, policy>>
\* history only
hist == <<staleSince, reappearedAt, userRemoved, userDropped, heldStrip>>
env == <<budget, throws, restores, handAdds>>
vars == <<run, work, disk, hist, env>>

Init ==
  /\ pc = "idle"
  /\ cur = NoName
  /\ todo = {}
  /\ removals = {}
  /\ removed = {}
  /\ suspects = {}
  /\ hold = FALSE
  /\ holds = HoldBudget
  /\ budget = FailBudget
  /\ throws = ThrowBudget
  /\ restores = RestoreBudget
  /\ handAdds = HandAddBudget
  /\ native = [n \in Names |-> IF n \in OwnedAtStart THEN "v1" ELSE "none"]
  /\ owned = native
  /\ pending = [n \in Names |-> FALSE]
  /\ removedHere = [n \in Names |-> FALSE]
  /\ nextOwn = native
  /\ nextPending = [n \in Names |-> FALSE]
  /\ heldNames = {}
  /\ policy = [n \in Names |-> "given"]
  /\ staleSince = [n \in Names |-> FALSE]
  /\ reappearedAt = [n \in Names |-> FALSE]
  /\ userRemoved = [n \in Names |-> FALSE]
  /\ userDropped = [n \in Names |-> FALSE]
  /\ heldStrip = FALSE

\* ---- guards shared by several steps ---------------------------------------
\* the shared policy gives the name to Claude here
Given(n) == policy[n] = "given"
\* what the location wants (mcp.ts:423-426, 694-695): given, not ignored, and
\* not removed on this device
Desired(n) == Given(n) /\ n \notin Ignored /\ removedHere[n] = FALSE
Absent(n) == native[n] = "none"
OwnedAbsent(n) == owned[n] # "none" /\ Absent(n)
\* ownedFor (mcp.ts:256-260): reconcile does not see an ignored name's ownership
OwnedView(n) == IF n \in Ignored THEN "none" ELSE owned[n]
\* an owned absence enplace caused: its add failed after its remove succeeded,
\* or its remove failed after it had deleted the entry
MarkedAbsence(n) == OwnedAbsent(n) /\ pending[n]
\* an owned absence nothing marks: the user removed the entry
UnmarkedAbsence(n) == OwnedAbsent(n) /\ pending[n] = FALSE
\* claude put the owned entry back while its marker still stood
StaleMarker(n) == pending[n] /\ ~Absent(n)
\* reconcile's hold branch (mcp.ts:177-179) needs an owned absence
HoldCandidate(n) == hold /\ Desired(n) /\ OwnedView(n) # "none" /\ Absent(n)
\* ... and is skipped while the name is in the retry list (pendingAddAt, 177)
Held(n) == HoldCandidate(n) /\ pending[n] = FALSE
\* what reconcile puts in r.set (mcp.ts:180-182)
Queued(n) == Desired(n) /\ native[n] # "v2" /\ ~Held(n) /\
             (Absent(n) \/ native[n] = OwnedView(n))
\* what reconcile puts in r.remove (mcp.ts:191): the location no longer wants it
Removable(n) == ~Desired(n) /\ native[n] # "none" /\ native[n] = OwnedView(n)
\* the strip list (mcp.ts:645-665, 264-265): an unowned entry the policy turns
\* off here, and only in a run that captured
StripAllowed == ~hold
Strippable(n) == StripAllowed /\ policy[n] = "dropped" /\ n \notin Ignored /\
                 native[n] # "none" /\ owned[n] = "none"
\* capture's removal target (capture.ts:359-363): an owned absence the marker
\* does not cover, for a name the agent does not manage itself. The absence
\* test, the marker test and the ignore test are the three guards.
RemovalTarget(n) == owned[n] # "none" /\ Absent(n) /\ pending[n] = FALSE /\ n \notin Ignored
\* r.own for each name (mcp.ts:162-196), before any CLI outcome
OwnsAfter(n) ==
  IF Desired(n)
  THEN IF Absent(n)
       THEN IF Held(n) THEN OwnedView(n) ELSE "v2"
       ELSE IF native[n] = "v2"
            THEN IF OwnedView(n) = "none" THEN "none" ELSE "v2"
            ELSE IF native[n] = OwnedView(n) THEN "v2" ELSE OwnedView(n)
  ELSE "none"

\* ---- one run --------------------------------------------------------------
\* A writable sync: capture first (sync.ts:566-590), then plan and render.
StartCapture ==
  /\ pc = "idle"
  /\ pc' = "capture"
  /\ hold' = FALSE
  /\ UNCHANGED <<cur, todo, removals, removed, suspects, holds, work, disk, hist, env>>

\* A sync whose capture did not run (!captured): hold = TRUE for the whole run.
StartHeld ==
  /\ pc = "idle"
  /\ holds > 0
  /\ pc' = "plan"
  /\ hold' = TRUE
  /\ holds' = holds - 1
  /\ UNCHANGED <<cur, todo, removals, removed, suspects, work, disk, hist, env>>

\* capture.ts:277, 357-373. Markers for names back on the surface are dropped,
\* the removal loop tests the pre-prune marker list, and an owned absence
\* without a marker loses its ownership and, while the policy gives the name,
\* gains a removal record on this device. A record whose name is back or no
\* longer given is dropped. The policy is not written.
RecordKept(n) == removedHere[n] /\ Absent(n) /\ Given(n)
Capture ==
  /\ pc = "capture"
  /\ pending' = [n \in Names |-> pending[n] /\ Absent(n)]
  /\ removedHere' = [n \in Names |-> RecordKept(n) \/ (RemovalTarget(n) /\ Given(n))]
  /\ owned' = [n \in Names |-> IF RemovalTarget(n) THEN "none" ELSE owned[n]]
  /\ policy' = policy
  /\ pc' = "plan"
  /\ UNCHANGED <<cur, todo, removals, removed, suspects, hold, holds, native, work,
                 hist, env>>

\* reconcile (mcp.ts:157-198) over the surface, the owned hashes, the desired v2
\* definition and the marker list, plus the strip entries (971). nextPending
\* drops the markers of names the apply read sees on the surface (mcp.ts:989),
\* before any CLI call runs.
Plan ==
  /\ pc = "plan"
  /\ todo' = {n \in Names : Queued(n)}
  /\ removals' = {n \in Names : Removable(n) \/ Strippable(n)}
  /\ removed' = {}
  /\ suspects' = {}
  /\ nextOwn' = [n \in Names |-> OwnsAfter(n)]
  /\ nextPending' = [n \in Names |-> pending[n] /\ Absent(n)]
  /\ heldNames' = {n \in Names : Held(n)}
  /\ pc' = "render"
  /\ UNCHANGED <<cur, hold, holds, disk, hist, env>>

\* A CLI call exits non-zero, or throws something other than ENOENT (a timeout,
\* exec.ts:66-76). runClaudeMcp catches the throw per call (claude.ts:97-100,
\* 105, 118, 135) and records the same outcome as for a non-zero exit, so both
\* share every branch below.
CallFails ==
  \/ /\ budget > 0
     /\ budget' = budget - 1
     /\ throws' = throws
  \/ /\ throws > 0
     /\ throws' = throws - 1
     /\ budget' = budget

\* the remove loop for names the location drops and for strip entries
\* (claude.ts:101-108), run before the set loop. A failed or thrown call reports
\* the name, keeps its ownership (mcp.ts:982) and goes on to the next name.
RemoveDropped ==
  /\ pc = "render"
  /\ removals # {}
  /\ \E n \in removals :
       /\ removals' = removals \ {n}
       /\ \/ /\ native' = [native EXCEPT ![n] = "none"]
             /\ heldStrip' = (heldStrip \/ (hold /\ owned[n] = "none"))
             /\ UNCHANGED <<pc, cur, todo, removed, suspects, hold, holds, work,
                            owned, pending, removedHere, policy, staleSince,
                            reappearedAt, userRemoved, userDropped, env>>
          \/ /\ CallFails
             /\ nextOwn' = [nextOwn EXCEPT ![n] = OwnedView(n)]
             /\ UNCHANGED <<pc, cur, todo, removed, suspects, hold, holds,
                            nextPending, heldNames, disk, hist, restores, handAdds>>

\* runClaudeMcp's set loop: a present entry is removed before add-json.
Pick ==
  /\ pc = "render"
  /\ removals = {}
  /\ todo # {}
  /\ \E n \in todo :
       /\ \/ native[n] # "none" /\ pc' = "cliRemove" /\ cur' = n
          \/ native[n] = "none" /\ pc' = "cliAdd" /\ cur' = n
       /\ UNCHANGED <<todo, removals, removed, suspects, hold, holds, work, disk,
                       hist, env>>

Finish ==
  /\ pc = "render"
  /\ removals = {}
  /\ todo = {}
  /\ pc' = "persist"
  /\ UNCHANGED <<cur, todo, removals, removed, suspects, hold, holds, work, disk,
                 hist, env>>

\* claude mcp remove, the pre-add step (claude.ts:111-122). A failed or thrown
\* call may have deleted the entry before it failed. It reports the name as
\* failed either way, keeps its old ownership and goes on to the next name.
RemoveEntry ==
  /\ pc = "cliRemove"
  /\ native[cur] # "none"
  /\ \/ /\ native' = [native EXCEPT ![cur] = "none"]
        /\ removed' = removed \cup {cur}
        /\ pc' = "cliAdd"
        /\ UNCHANGED <<cur, todo, removals, suspects, hold, holds, work, owned,
                       pending, removedHere, policy, hist, env>>
     \/ /\ CallFails
        /\ native' \in {native, [native EXCEPT ![cur] = "none"]}
        /\ suspects' = suspects \cup {cur}
        /\ todo' = todo \ {cur}
        /\ nextOwn' = [nextOwn EXCEPT ![cur] = OwnedView(cur)]
        /\ pc' = "render"
        /\ cur' = NoName
        /\ UNCHANGED <<removals, removed, hold, holds, nextPending, heldNames,
                       owned, pending, removedHere, policy, hist, restores,
                       handAdds>>

\* claude mcp add-json (claude.ts:123-138). Success records the new hash and
\* clears the marker. A failed or thrown call keeps the old ownership (keep())
\* and sets the marker only when this run removed the entry first (133, 137), or
\* when the plan already kept it for an absent name (mcp.ts:989).
AddEntry ==
  /\ pc = "cliAdd"
  /\ native[cur] = "none"
  /\ \/ /\ native' = [native EXCEPT ![cur] = "v2"]
        /\ nextOwn' = [nextOwn EXCEPT ![cur] = "v2"]
        /\ nextPending' = [nextPending EXCEPT ![cur] = FALSE]
        /\ todo' = todo \ {cur}
        /\ pc' = "render"
        /\ cur' = NoName
        /\ UNCHANGED <<removals, removed, suspects, hold, holds, heldNames, owned,
                       pending, removedHere, policy, hist, env>>
     \/ /\ CallFails
        /\ nextOwn' = [nextOwn EXCEPT ![cur] = OwnedView(cur)]
        /\ nextPending' = [nextPending EXCEPT
                              ![cur] = cur \in removed \/ nextPending[cur]]
        /\ todo' = todo \ {cur}
        /\ pc' = "render"
        /\ cur' = NoName
        /\ UNCHANGED <<removals, removed, suspects, hold, holds, heldNames, disk,
                       hist, restores, handAdds>>

\* The second read (mcp.ts:990-999), then setPendingAdd and setOwned
\* (1000-1002). A failed pre-add remove gains a marker only when its entry is
\* gone, and a marker never outlives the entry that wants the name.
FoundGone(n) == n \in suspects /\ Absent(n)
Persist ==
  /\ pc = "persist"
  /\ owned' = nextOwn
  /\ pending' = [n \in Names |-> (nextPending[n] \/ FoundGone(n)) /\ Desired(n)]
  /\ staleSince' = [n \in Names |-> FALSE]
  /\ pc' = "idle"
  /\ cur' = NoName
  /\ UNCHANGED <<todo, removals, removed, suspects, hold, holds, nextOwn,
                 nextPending, heldNames, native, removedHere, policy, reappearedAt,
                 userRemoved, userDropped, heldStrip, env>>

\* ---- between runs ---------------------------------------------------------
\* the definition or the entry that gives it is gone, so reconcile now removes
\* the entry, and a removal record for it ends at the next capture.
Drop ==
  /\ pc = "idle"
  /\ \E n \in Names :
       /\ Given(n)
       /\ policy' = [policy EXCEPT ![n] = "dropped"]
       /\ userDropped' = [userDropped EXCEPT ![n] = TRUE]
       /\ UNCHANGED <<run, work, native, owned, pending, removedHere, staleSince,
                       reappearedAt, userRemoved, heldStrip, env>>

\* claude puts the owned definition back on the surface by itself
Reappear ==
  /\ pc = "idle"
  /\ \E n \in Names :
       /\ OwnedAbsent(n) /\ pending[n]
       /\ native' = [native EXCEPT ![n] = owned[n]]
       /\ staleSince' = [staleSince EXCEPT ![n] = TRUE]
       /\ reappearedAt' = [reappearedAt EXCEPT ![n] = TRUE]
       /\ UNCHANGED <<run, work, owned, pending, removedHere, policy,
                       userRemoved, userDropped, heldStrip, env>>

\* the user deletes an entry nothing marks: one the location wants, so capture
\* has to attribute the absence to the user, or one the user told enplace to
\* leave alone
UserRemove ==
  /\ pc = "idle"
  /\ \E n \in Names :
       /\ Desired(n) \/ (n \in Ignored /\ Given(n))
       /\ native[n] # "none" /\ pending[n] = FALSE
       /\ native' = [native EXCEPT ![n] = "none"]
       /\ userRemoved' = [userRemoved EXCEPT ![n] = TRUE]
       /\ UNCHANGED <<run, work, owned, pending, removedHere, policy, staleSince,
                       reappearedAt, userDropped, heldStrip, env>>

\* `enplace restore mcp:<name>` (sync.ts:357, surfaces.ts:110-117): the record
\* is cleared, so the location wants the name again and the next render puts
\* it back. The removal no longer stands.
Restore ==
  /\ pc = "idle"
  /\ restores > 0
  /\ \E n \in Names :
       /\ removedHere[n]
       /\ removedHere' = [removedHere EXCEPT ![n] = FALSE]
       /\ userRemoved' = [userRemoved EXCEPT ![n] = FALSE]
       /\ restores' = restores - 1
       /\ UNCHANGED <<run, work, native, owned, pending, policy, staleSince,
                       reappearedAt, userDropped, heldStrip, budget, throws,
                       handAdds>>

\* the user adds an entry by hand under a name the policy has dropped
HandAdd ==
  /\ pc = "idle"
  /\ handAdds > 0
  /\ \E n \in Names :
       /\ policy[n] = "dropped" /\ n \notin Ignored
       /\ native[n] = "none" /\ owned[n] = "none"
       /\ native' = [native EXCEPT ![n] = "v1"]
       /\ handAdds' = handAdds - 1
       /\ UNCHANGED <<run, work, owned, pending, removedHere, policy, hist,
                       budget, throws, restores>>

Next == StartCapture \/ StartHeld \/ Capture \/ Plan \/ RemoveDropped \/ Pick \/
        Finish \/ RemoveEntry \/ AddEntry \/ Persist \/ Drop \/ Reappear \/
        UserRemove \/ Restore \/ HandAdd

\* Weak fairness on every runner step. The CLI outcome is a branch of the step,
\* not a separate action, so no fairness is claimed on an outcome. StartHeld,
\* Drop, Reappear, UserRemove, Restore and HandAdd are environment steps with no
\* fairness: the environment may spend a held run, drop a name, put an entry
\* back, remove one, restore one or add one.
Spec == Init /\ [][Next]_vars /\ WF_vars(StartCapture) /\ WF_vars(Capture) /\
        WF_vars(Plan) /\ WF_vars(RemoveDropped) /\ WF_vars(Pick) /\
        WF_vars(Finish) /\ WF_vars(RemoveEntry) /\ WF_vars(AddEntry) /\
        WF_vars(Persist)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages
  /\ cur \in Names \cup {NoName}
  /\ todo \subseteq Names
  /\ removals \subseteq Names
  /\ removed \subseteq Names
  /\ suspects \subseteq Names
  /\ hold \in BOOLEAN
  /\ holds \in 0..HoldBudget
  /\ native \in [Names -> Values]
  /\ owned \in [Names -> Values]
  /\ pending \in [Names -> BOOLEAN]
  /\ removedHere \in [Names -> BOOLEAN]
  /\ nextOwn \in [Names -> Values]
  /\ nextPending \in [Names -> BOOLEAN]
  /\ heldNames \subseteq Names
  /\ policy \in [Names -> Policies]
  /\ staleSince \in [Names -> BOOLEAN]
  /\ reappearedAt \in [Names -> BOOLEAN]
  /\ userRemoved \in [Names -> BOOLEAN]
  /\ userDropped \in [Names -> BOOLEAN]
  /\ heldStrip \in BOOLEAN
  /\ budget \in 0..FailBudget
  /\ throws \in 0..ThrowBudget
  /\ restores \in 0..RestoreBudget
  /\ handAdds \in 0..HandAddBudget

\* add-json is only called for a name the surface does not define
\* (claude.ts:111-122).
NoAddOverPresent == pc = "cliAdd" => native[cur] = "none"

\* a removal record is written, and kept, only for a name the surface does not
\* define at the capture read (capture.ts:277, 360). Checked as capture hands
\* over to the plan; a hand add between runs leaves a record over a present
\* entry until the next capture drops it.
NoRecordWhilePresent ==
  (pc = "plan" /\ ~hold) => \A n \in Names : removedHere[n] => Absent(n)

\* Every owned absence at the capture read is attributed: our own failed
\* replacement carries a marker (mcp.ts:989-1001), anything else is the user's
\* removal.
AbsenceAttributed ==
  pc = "capture" => \A n \in Names :
    OwnedAbsent(n) => pending[n] \/ userRemoved[n]

\* capture never turns our own failed replacement into a removal record
\* (capture.ts:359-366). A record needs a removal by the user.
OwnAbsenceNotRecorded ==
  \A n \in Names : userRemoved[n] = FALSE => removedHere[n] = FALSE

\* A removal inside one agent stays on this device (capture.ts:365, and the
\* removed_locally note): the shared policy changes only when the user edits it.
PolicyUntouched ==
  \A n \in Names : policy[n] = "dropped" => userDropped[n]

\* enplace leaves a name the agent manages itself alone: it records no removal
\* for it (capture.ts:360), never installs it and never removes it
\* (mcp.ts:256-260, 423-426).
IgnoredLeftAlone ==
  \A n \in Ignored :
    /\ removedHere[n] = FALSE
    /\ native[n] # "v2"
    /\ (Absent(n) /\ n \in OwnedAtStart) => userRemoved[n]

\* An unowned entry is stripped only by a run that captured (mcp.ts:645-647):
\* capture is what moves a native entry's credentials to safety first.
NoStripWhileHeld == heldStrip = FALSE

\* The apply-side marker drop (mcp.ts:989): between runs, a marker only stands
\* over a present entry in the window between the environment putting the
\* entry back and the next run reading the surface.
MarkerClearedOnSight ==
  pc = "idle" => \A n \in Names : staleSince[n] = FALSE /\ pending[n] => Absent(n)

\* reconcile never holds an owned absence that carries a marker
\* (mcp.ts:177-179): a marked absence is retried even when capture was skipped,
\* so it never appears in the plan's held list.
NoMarkedHold ==
  (pc = "render" \/ pc = "persist") =>
    \A n \in Names : n \in heldNames => pending[n] = FALSE

\* A genuine user removal is recorded, not re-added: while the user's removal
\* stands, enplace never installs the wanted definition over it.
NoReAddUserRemoval ==
  \A n \in Names : userRemoved[n] => native[n] # "v2"

\* Reach predicates.
\* the failed add strands an owned entry: absent, owned, marked. The entry's own
\* remove succeeded, so the marker is the add's and not the second read's.
PendingMarker == \E n \in removed : MarkedAbsence(n)
\* a held run still queues the marked absence (mcp.ts:177-179)
HeldRetryQueued == pc = "render" /\ hold /\
                   \E n \in Names : pending[n] /\ n \in todo
\* claude put the marked entry back, so the marker now covers a present entry
StaleMarkerSeen == \E n \in Names : StaleMarker(n)
\* a held run keeps an unmarked user absence instead of writing over it
HeldUserAbsence == pc = "plan" /\ hold /\
                   \E n \in Names : userRemoved[n] /\ UnmarkedAbsence(n)
\* the user removed an entry it had earlier put back after a strand
RemovedAfterReappear ==
  \E n \in Names : reappearedAt[n] /\ userRemoved[n] /\ Absent(n)
\* a later capture recorded that removal on this device
RecordedUserRemoval == \E n \in Names : userRemoved[n] /\ removedHere[n] /\ Given(n)
\* a restore brought a removed entry back
RestoredAfterRemoval ==
  restores < RestoreBudget /\ \E n \in Names : native[n] = "v2" /\ owned[n] = "v2"
\* the policy stopped giving a name that had a removal record, and the record ended
RecordEndedByDrop ==
  pc = "idle" /\ \E n \in Names : userRemoved[n] /\ userDropped[n] /\ removedHere[n] = FALSE /\ owned[n] = "none"
\* the user removed an entry the agent manages itself, and nothing was recorded
IgnoredRemovalSeen == pc = "plan" /\ \E n \in Ignored : userRemoved[n] /\ Absent(n)
\* a call failed and another threw, and the run still reached its persist step
\* with the marker of an entry it removed
MarkerKeptAcrossThrow ==
  pc = "persist" /\ budget < FailBudget /\ throws < ThrowBudget /\
  \E n \in removed : nextPending[n]
\* a pre-add remove exited non-zero after deleting the entry, and the second
\* read left a marker for it
GoneAfterFailedRemove ==
  pc = "idle" /\ throws = ThrowBudget /\ \E n \in suspects : MarkedAbsence(n)
\* the same for a remove that threw
GoneAfterThrownRemove ==
  pc = "idle" /\ budget = FailBudget /\ \E n \in suspects : MarkedAbsence(n)
\* a pre-add remove failed and changed nothing, so the entry got no marker
KeptAfterFailedRemove ==
  pc = "idle" /\ \E n \in suspects : ~Absent(n) /\ pending[n] = FALSE
\* a hand-added entry under a dropped name was stripped
Stripped == handAdds < HandAddBudget /\ pc = "persist" /\
            \A n \in Names : policy[n] = "dropped" => Absent(n)
\* the goal Restored asks for: every name given and installed, no marker left
RestoredGoal == \A n \in Names : Desired(n) /\ native[n] = "v2" /\
                pending[n] = FALSE

\* Every run that takes the lock returns to idle: each CLI call completes.
RunsFinish == (pc # "idle") ~> (pc = "idle")

\* Once failures and held runs are spent, retries install what the location
\* still wants. A name the policy dropped, the agent manages itself or the user
\* removed here is exempt.
Restored ==
  (budget = 0 /\ holds = 0 /\ pc = "idle")
  ~> (\A n \in Names : ~Desired(n) \/ native[n] = "v2")

\* A marked absence is retried by the next run whether or not that run captures
\* (mcp.ts:177-179), so its restoration needs no writable sync and no hold
\* budget: once failures stop, no marker survives over an uninstalled name.
MarkedRestored ==
  (budget = 0 /\ pc = "idle" /\ \E n \in Names : MarkedAbsence(n))
  ~> (\A n \in Names : (Desired(n) /\ pending[n]) => native[n] = "v2")

\* A genuine user removal of a name the location wanted becomes a removal
\* record on this device (capture.ts:359-373) instead of being retried back
\* onto the surface. The record is not owed once the policy stops giving the
\* name, or for a name the agent manages itself.
RemovalRecorded ==
  \A n \in Names \ Ignored : userRemoved[n] ~> (removedHere[n] \/ ~Given(n))
====
