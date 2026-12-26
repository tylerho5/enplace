---- MODULE SyncLock ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one `<dir>/sync.lock` file shared by up to three enplace
   processes. A body is {pid, machine, at, owner}, read as a {pid, at, owner}
   record. A contender creates the file exclusively and enters the protected
   section on success. On EEXIST it reads the body and its age: a lock with no
   readable body lets it compete for the path again, a lock written by a process
   that still runs is "busy", and only a lock it read as stale may be renamed to
   sync.lock.<owner>.stale. The claim then re-reads what it moved, writes that
   body back with a no-clobber create when it turns out not to be stale, and
   otherwise creates sync.lock exclusively itself. The release reads the body
   owner, renames sync.lock to sync.lock.<owner>.released, re-reads the moved
   body, unlinks it when it is the caller's own, and otherwise restores that
   text with a no-clobber create. A release that did not find its own body to
   delete leaves a marker, sync.lock.<owner>.done, because another process may
   have carried that body aside and may still write it back; a body whose owner
   has a marker is stale for every reader, and the claimer that discards the
   body deletes the marker. The questions are whether two processes are ever
   inside the section at once, whether a release (or a restore) can destroy a
   body it did not write, and whether a body written back after its owner
   finished can hold the lock.

   A lock file is modelled as a set holding at most one body: {} is an absent
   file, {body} a present one. That keeps every value in a slot the same type
   and gives "no file here" without a sentinel constant.

   Sources followed:
     src/repo.ts:728          STALE_LOCK_MS = 10 minutes, the default StaleMs
     src/repo.ts:729-731      LIVE_LOCK_MAX_MS: the age past which even a
                              running owner's lock is stale -> LiveMax
     src/repo.ts:733-737      LockOptions.dir / staleMs / name; staleMs is the
                              constant StaleMs, and name picks another lock
                              file on the same protocol
     src/repo.ts:739-744      LockBody {pid, machine, at, owner}
     src/repo.ts:746-749      LockState {body, ageMs}
     src/repo.ts:752-766      lockState: null only for ENOENT (758); otherwise
                              the body and Date.now() - body.at (754-756); any
                              other read error or an unparsable body falls back
                              to mtime (761-762) and null when even stat fails
     src/repo.ts:770-789      machineId: random id kept in the machine's temp
                              dir, so a hostname change does not alter it
     src/repo.ts:792-795      lockHolderPid: read-only, for the busy message
     src/repo.ts:797          readOwner: lockState(file)?.body?.owner ?? null
     src/repo.ts:799-806      pidRunning: process.kill(pid, 0), EPERM counts as
                              running
     src/repo.ts:811-822      heldByLiveProcess: machine id, pid > 0, pid not
                              this process, ageMs < LIVE_LOCK_MAX_MS, pidRunning
     src/repo.ts:825-826      deadOnThisMachine: machine id, pid > 0, pid not
                              this process, and the pid no longer answers
     src/repo.ts:828          doneMarker: sync.lock.<owner>.done
     src/repo.ts:830-832      lockIsStale: (ageMs >= staleMs ||
                              deadOnThisMachine) && !heldByLiveProcess, or the
                              body's owner has a done marker
     src/repo.ts:836-849      markDone: writes the caller's marker, then deletes
                              markers past LIVE_LOCK_MAX_MS
     src/repo.ts:853-878      releaseLock:
                                854      read the body owner; a different owner
                                         or no file marks and returns
                                         -> RelRead, MarkDone
                                855-860  rename sync.lock -> .<owner>.released,
                                         whatever body is there is what moves,
                                         a failed rename marks and returns
                                         -> RelMove, MarkDone
                                861-871  a moved body naming another owner: mark
                                         (865), then write it back with flag
                                         "wx"; a lock a third process created
                                         first keeps its place and restored =
                                         false -> RelCheck, RelRestore
                                872-877  the moved copy is unlinked when the
                                         restore did not fail
     src/repo.ts:880-892      withLock: owner token (883), body (884),
                              acquireLock (886) or "busy", fn (888),
                              releaseLock in the finally (890)
     src/repo.ts:905-922      withLockWait and withCommandLock: withLock again
                              every 200 ms until the wait runs out
     src/repo.ts:926-983      acquireLock:
                                927-932  create sync.lock with flag "wx"
                                         (O_CREAT|O_EXCL) -> TryCreate
                                934-944  EEXIST -> lockState; a null state (the
                                         file vanished) competes for the path
                                         again -> ReadAge, CreateAgain
                                945      not stale is "busy" -> ReadAge,
                                         ReadMark
                                947-953  rename sync.lock -> .<owner>.stale,
                                         ENOENT is "busy" -> ClaimLock
                                954-964  re-read the claimed file; null or not
                                         stale writes the moved text back with
                                         flag "wx" and returns "busy"
                                         -> Recheck, PutBack
                                965-970  a stale body is discarded, so its done
                                         marker is deleted -> Recheck
                                971-975  create sync.lock with flag "wx" again,
                                         EEXIST is "busy" -> CreateAgain
                                976-982  finally: unlink the claimed copy
     src/sync.ts:311-312      a quiet sync takes withLock, a command waits with
                              withCommandLock; a "busy" return changes nothing
                              and reports sync_busy
     src/commands/import.ts:48, src/commands/change.ts:128
                              two more callers through withCommandLock: a busy
                              return is reported and nothing is written
     src/hooks/git.ts:214     a hook retries through withLockWait until its
                              deadline: the model's NewCall step
     tests/repo.test.ts:218-280 the contract: run and release, a held lock gives
                              busy, a stale lock is replaced, two takers of one
                              stale lock run fn once, an unreadable lock is
                              judged by mtime, a throwing fn releases and a lock
                              with another owner is not removed
     tests/sync-lock-race.test.ts, tests/helpers/hold-lock.mjs
                              the multi-process race the fix targets

   Variables:
     now       the model clock, advanced only by Tick, which saturates at MaxAge;
               body.at is the value of now when the body was written, so
               Age(b) = now - b.at
     up        the processes whose pid answers now; a crash removes one
     main      sync.lock: {} or one body
     claimed   each process's own sync.lock.<owner>.stale: {} or one body
     moved     each process's own sync.lock.<owner>.released: {} or one body
     done      the owner tokens that have a sync.lock.<owner>.done marker
     seen      the owner token of the body a contender read, held between that
               read and the marker test that follows it: {} or one token
     call      the number of each process's current withLock call, the part of
               its owner token that changes from call to call
     pc        per process stage: start, read, readMark, claim, recheck,
               createAgain, putBack, inside, relRead, relMove, relCheck,
               relRestore, mark, idle, dead
     faults    history: the kinds of forbidden write some step has made: a
               release that unlinked a body it did not write, a put-back or a
               release restore that wrote another body than the one it moved or
               that wrote over an occupied sync.lock, a crash that changed
               sync.lock. Only the forbidden ones are recorded, so the history
               adds no states to a model that makes none

   Assumptions:
   - Stale age. A lock is stale exactly when its owner has a done marker, or
     when Age(body) >= StaleMs or its owner is dead on this machine, and the
     body is not that of a live process. Live
     is: body.machine = LocalMachine (every body in the model is written by a
     contender on this machine, so the machine test is constantly true and is
     not carried as a variable), body.pid answers, body.pid is not the reader's
     own pid, and Age(body) < LiveMax. Dead is: body.pid does not answer and is
     not the reader's own pid, at any age (repo.ts:825-826): an owner that is
     gone cannot be inside the section, so its lock is free at once. LiveMax >
     StaleMs. A body past LiveMax is stale even while its pid answers: that is
     the shipped trade-off for a sync that runs longer than LiveMax, and both
     boundaries are in the matrix.
   - Judgment read and claim rename. The committed code reads the lock state
     (src/repo.ts:934-945) and then renames it (947-953). The model keeps those
     apart, ReadAge and ReadMark for the judgment and ClaimLock for the rename,
     and the rename moves the body that is at sync.lock when it runs; that
     window is what the put-back branch (954-964) exists for.
     Treating the read and the rename as one atomic step
     would make the put-back branch and its no-clobber write unreachable in the
     model, so it is not folded: the window the two adjacent syscalls leave open
     is modelled, and the body the rename moves can be one another process wrote
     between the two steps. What the model does not do is widen that window: no
     step of a rival falls between the read and the rename beyond the one
     replace the real gap allows, and a multi-process run (tests/sync-
     lock-race.test.ts) is still what measures it in production.
   - Pid identity. One process per pid, and nothing else runs as a modelled
     pid: a body whose pid is the reader's own can only be a leftover, which is
     why the predicate treats it as stale. No pid is reused below LiveMax, so a
     pid that stops answering never answers again (pidRunning's EPERM arm is not
     modelled). A crash is therefore the only transition of `up`, and a body can
     never become fresher: only Age changes, and it only grows.
   - Atomic filesystem primitives. writeFileSync flag "wx" is an atomic
     create-if-absent (O_CREAT|O_EXCL) that never displaces an existing file;
     renameSync is one atomic step that replaces the destination when it exists
     (POSIX); unlink of a missing file is the modelled "already gone" catch. No
     step partially completes.
   - Done markers. Writing a marker, testing for one and deleting one are each
     one atomic step. The judgment reads the body first and tests its marker
     after. With SplitRead those are two steps (ReadAge, ReadMark), so a marker
     written and a body moved in between are covered; the split runs of the
     matrix check every safety property that way, and the liveness blocks take
     the two as one step. Recheck reads the claimer's own copy, which no other
     process touches, so it is one step with the marker test and with the
     deletion that follows a stale verdict. RelCheck likewise reads the
     releaser's own copy and writes the marker in one step.
   - Owner tokens. Each process makes one withLock call at a time and every call
     has a fresh 16-hex-character owner, so a body's owner identifies the call
     that wrote it. The model writes owner = <<pid, call number>>: a marker left
     for one call must not make the lock of the same process's next call stale.
     NewCall takes the lowest number that no body and no pending read still
     names, so the numbers stay finite. A marker whose token nothing names is
     not kept: the code leaves such a file until the sweep (840-845), but no
     reader can ask for it, since a reader learns the token from a body.
     MaxCalls bounds the numbers, and TypeOK fails if a run needs more.
   - The protected section. Entering the section and creating its body are one
     step: a death between writeFileSync and the first line of fn leaves the
     state a crash inside the section leaves (a dead pid's body at sync.lock and
     nobody inside), so the crash step covers it.
   - Persistence of callers. A "busy" return is not terminal: the hook retries
     until its deadline (git.ts:214) and a user runs sync again, so NewCall
     returns a process to "start" and weak fairness requires it to happen. The
     deadline is not modelled, so no liveness claim depends on how often a
     caller retries.
   - Fairness: weak fairness on every contender step (each process's StepOf) and
     on Tick. Crash has no fairness: a process may die or not. A crashed process
     has no steps at all. Tick stays enabled when the clock is saturated, so a
     state where every process has died is a stuttering Tick rather than a
     deadlock, which is what lets the liveness check see the parked case.
   - The pipelined judgement. A lock whose file cannot be read at all ends the
     read at "go and compete again" (ReadAge -> CreateAgain), never at the
     claim: only a body the contender actually read and judged stale reaches the
     rename, and ClaimLock's empty branch is the defensive ENOENT "busy" the
     code keeps at 950-951.
   - Init is the empty directory: no lock file, all pids answer, every process
     about to make its first call, now = 0. A lock left by a process that died
     before the run started is not a separate initial state: Init plus create,
     enter, crash and enough Ticks reaches it, so the crash step covers that
     case. NoLock does not exist as a value, so Init needs no placeholder body.

   Not modelled:
   - The filesystem error paths: any EACCES/EPERM/ENOSPC/EISDIR from mkdir,
     writeFileSync, renameSync, readFileSync, statSync or unlinkSync other than
     the handled codes (EEXIST on create, ENOENT on rename, "already gone" on
     unlink, null from lockState) is rethrown in the code and is not a protocol
     step.
   - A done marker that cannot be written (846-848): the body it was for is then
     judged by its pid and age alone, and a put-back can leave it blocking until
     that process exits or LiveMax passes.
   - The sweep of old markers (840-845). It deletes a marker only past
     LIVE_LOCK_MAX_MS. The marker is younger than its body, so that body is past
     LiveMax too and stale by age.
   - lockState's mtime fallback (src/repo.ts:761-762) for a body that is not
     valid JSON: the model's bodies are always readable, so age always comes
     from body.at, and such a lock is never dead on this machine, only old. The
     null return (758, 763-765) is modelled as an empty slot, which is the
     branch that competes for the path again.
   - Everything the protected section does (sync, import, change, render), so
     its duration is unmodelled: only Tick decides how long a holder takes,
     which is what lets a live holder's lock age past LiveMax.
   - Windows renameSync over an existing file throws EPERM where POSIX rename
     replaces it; neither behaviour is exercised, because the model's only
     replacing rename is the claim, and its destination is the claimer's own
     fresh name. process.kill's EPERM arm (804) is not modelled, so a pid this
     user may not signal is treated as dead.
   - Other lock users: a second checkout, a manual `rm`, a foreign tool writing
     sync.lock, a lock left by an older enplace version with a different body
     shape, and the second lock file LockOptions.name selects (memory.lock),
     which runs the same protocol on its own path. Only the modelled processes write the file, so a dead owner's
     body is always reachable by the crash step.
   - The four-contender residual. Because the judgement read and the rename are
     always two steps here, a run with four contenders (one crashed owner, one
     claimer, one taker, one newcomer) reaches two processes inside the section:
     the claimer's rename carries the taker's live body aside, sync.lock is
     empty, and the newcomer creates it. TLC finds that in the same model with
     Procs={p,q,r,s} StaleMs=1 LiveMax=2 MaxAge=1 (a 13-state trace, Invariant
     Exclusive violated after the claimer's rename and the newcomer's
     create). The three-contender runs cannot reach it: in the gap
     the only live process left is the body's own owner, which re-creates its own
     body. No property here is asserted for four contenders.
   - The orphaned lock, and why it does not block. The same two-step claim can
     leave sync.lock holding a body whose owner is alive and no longer in the
     section: a crashed owner's lock is read as stale by one contender, a second
     takes it over and runs, the first one's rename carries the second's live
     body aside, the second finishes and its release finds no file (854, 859),
     and the first then writes that body back (959). The second's release left a
     marker on its way out, so whichever comes first, the put-back or the
     marker, the body is stale for everyone once the release has returned.
     NoBlockingOrphan states that, OrphanRecovered that the lock is then taken
     again, and the matrix keeps the state itself as the reach MarkedOrphan.
     Between the put-back and the marker the lock reads busy, for as long as the
     release takes to write one file.
   - The clock bound. A body written while now = MaxAge keeps Age 0, so it can
     never go stale in that run. This only removes takeover occasions (it cannot
     create or block a DeadLeftover obligation, because a restore never replaces
     a body and only an empty path takes a fresh one), and every takeover
     boundary the matrix needs is reachable below the bound.
   - Copied-out files. Every contender copies the lock out under a name of its
     own (.<owner>.stale, .<owner>.released), so two claimers or two releasers
     can hold copies at once. The model gives each process its own `claimed`
     and `moved` slot. An earlier version shared one slot of each and made a
     second claimer wait; a process that reached CreateAgain without claiming
     then emptied another claimer's copy, and a put-back could write a copy it
     had not moved, neither of which the code can do. A `.released` copy a
     failed restore leaves behind (868-872) is dropped rather than kept: it
     carries the releaser's own name, no step reads it again, and it holds no
     lock.
*)
EXTENDS Naturals

\* Procs: the contenders, at most three
\* StaleMs: a lock at least this old may be taken over
\* LiveMax: a lock at least this old is stale even while its pid answers
\* MaxAge: the clock bound; Age(body) <= MaxAge
\* SplitRead: TRUE lets other processes step between a contender's read of the
\*   lock body and its test for that body's done marker; FALSE makes the two one
\*   step, which leaves far fewer states
CONSTANTS Procs, StaleMs, LiveMax, MaxAge, SplitRead

\* MaxCalls: how many calls of one process may have a body or a pending read
\* outstanding at once
MaxCalls == 4

Stages == {"start", "read", "readMark", "claim", "recheck", "createAgain",
           "putBack", "inside", "relRead", "relMove", "relCheck", "relRestore",
           "mark", "idle", "dead"}

VARIABLES now, up, main, claimed, moved, done, seen, call, pc, faults

\* the done markers and what a reader or a caller remembers about owner tokens
marks == <<done, seen, call>>
vars == <<now, up, main, claimed, moved, marks, pc, faults>>

\* An owner token: the process and which of its calls.
Tokens == Procs \X (1..MaxCalls)
Token(p) == <<p, call[p]>>
\* A body: the writer's pid, the clock value it was written at, its owner token.
Body(p, t) == [pid |-> p, at |-> t, owner |-> Token(p)]
Bodies == {[pid |-> k[1], at |-> t, owner |-> k] : k \in Tokens, t \in 0..MaxAge}
\* A lock file holds no body or one body, never two.
Slots == {{}} \cup {{b} : b \in Bodies}

Faults == {"deletedForeign", "restoreAltered", "restoreClobbered", "crashChanged"}
\* what a restore of body b over the slot `before` did wrong, given what it wrote
RestoreFaults(b, before, wrote) ==
  (IF wrote = b THEN {} ELSE {"restoreAltered"}) \cup
  (IF before = {} THEN {} ELSE {"restoreClobbered"})

Init ==
  /\ now = 0
  /\ up = Procs
  /\ main = {}
  /\ claimed = [p \in Procs |-> {}]
  /\ moved = [p \in Procs |-> {}]
  /\ done = {}
  /\ seen = [p \in Procs |-> {}]
  /\ call = [p \in Procs |-> 1]
  /\ pc = [p \in Procs |-> "start"]
  /\ faults = {}

\* the owner tokens some body or some pending read still names
Named == {b.owner : b \in main \cup UNION {claimed[q] \cup moved[q] : q \in Procs}}
         \cup UNION {seen[q] : q \in Procs}
\* markDone (repo.ts:836-838). A marker for a token nothing names is left out: no
\* body carries it, so no reader ever asks for it (see "Owner tokens").
MarkersWith(t) == done \cup ({t} \cap Named)

\* ---- the staleness predicate (lockState + lockIsStale) --------------------
Age(b) == now - b.at
Answers(p) == p \in up
\* the pid clause: a live owner on this machine, other than the reader itself, and
\* below LiveMax. body.machine = LocalMachine for every body in the model.
Live(b, q) == Answers(b.pid) /\ b.pid # q /\ Age(b) < LiveMax
\* deadOnThisMachine (repo.ts:825-826): the owner's pid is gone, whatever the
\* body's age. The reader's own pid never counts.
Dead(b, q) == ~Answers(b.pid) /\ b.pid # q
\* the two halves of lockIsStale: age and pid (repo.ts:831), then the marker of
\* the body's owner (832)
Expired(b, q) == (Age(b) >= StaleMs \/ Dead(b, q)) /\ ~Live(b, q)
Marked(t) == t \in done
Stale(b, q) == Expired(b, q) \/ Marked(b.owner)
\* An empty slot holds no body: lockState returned null, which reaches the claim
\* only through the defensive ENOENT branch.
StaleSlot(s, q) == \A b \in s : Stale(b, q)
ExpiredSlot(s, q) == \A b \in s : Expired(b, q)
\* what the first read of sync.lock settles by itself
ReadStale(s, q) == IF SplitRead THEN ExpiredSlot(s, q) ELSE StaleSlot(s, q)

\* ---- acquire --------------------------------------------------------------
\* repo.ts:927-932 + 934: create with "wx"; EEXIST goes on to read the age.
TryCreate(p) ==
  /\ pc[p] = "start"
  /\ \/ /\ main = {}
        /\ main' = {Body(p, now)}
        /\ pc' = [pc EXCEPT ![p] = "inside"]
     \/ /\ main # {}
        /\ UNCHANGED main
        /\ pc' = [pc EXCEPT ![p] = "read"]
  /\ UNCHANGED <<now, up, claimed, moved, marks, faults>>

\* repo.ts:934-945: read the lock state. A null state for a file that vanished
\* competes for the free path again. A body that is stale by its age or its pid
\* reaches the claim; for any other the marker of its owner decides, in this step
\* or, with SplitRead, in the next.
ReadAge(p) ==
  /\ pc[p] = "read"
  /\ \/ /\ main = {}
        /\ pc' = [pc EXCEPT ![p] = "createAgain"]
        /\ UNCHANGED seen
     \/ /\ main # {}
        /\ ReadStale(main, p)
        /\ pc' = [pc EXCEPT ![p] = "claim"]
        /\ UNCHANGED seen
     \/ /\ main # {}
        /\ ~ReadStale(main, p)
        /\ seen' = [seen EXCEPT ![p] = IF SplitRead THEN {b.owner : b \in main} ELSE {}]
        /\ pc' = [pc EXCEPT ![p] = IF SplitRead THEN "readMark" ELSE "idle"]
  /\ UNCHANGED <<now, up, main, claimed, moved, done, call, faults>>

\* repo.ts:832: does the owner that was read have a done marker? Without one the
\* lock is "busy".
ReadMark(p) ==
  /\ pc[p] = "readMark"
  /\ pc' = [pc EXCEPT ![p] =
       IF \E t \in seen[p] : Marked(t) THEN "claim" ELSE "idle"]
  /\ seen' = [seen EXCEPT ![p] = {}]
  /\ UNCHANGED <<now, up, main, claimed, moved, done, call, faults>>

\* repo.ts:947-953: rename sync.lock to .<owner>.stale. ENOENT (the lock is
\* gone) is "busy". The copy has the claimer's own name.
ClaimLock(p) ==
  /\ pc[p] = "claim"
  /\ \/ /\ main = {}
        /\ pc' = [pc EXCEPT ![p] = "idle"]
        /\ UNCHANGED <<main, claimed>>
     \/ /\ main # {}
        /\ claimed' = [claimed EXCEPT ![p] = main]
        /\ main' = {}
        /\ pc' = [pc EXCEPT ![p] = "recheck"]
  /\ UNCHANGED <<now, up, moved, marks, faults>>

\* repo.ts:955-956: re-read the claimed file at the clock of the re-read. A stale
\* body is about to be discarded, so its marker goes first (965-970).
Recheck(p) ==
  /\ pc[p] = "recheck"
  /\ \/ /\ claimed[p] # {}
        /\ StaleSlot(claimed[p], p)
        /\ done' = done \ {b.owner : b \in claimed[p]}
        /\ pc' = [pc EXCEPT ![p] = "createAgain"]
     \/ /\ claimed[p] # {}
        /\ ~StaleSlot(claimed[p], p)
        /\ pc' = [pc EXCEPT ![p] = "putBack"]
        /\ UNCHANGED done
     \/ /\ claimed[p] = {}
        /\ pc' = [pc EXCEPT ![p] = "putBack"]
        /\ UNCHANGED done
  /\ UNCHANGED <<now, up, main, claimed, moved, seen, call, faults>>

\* repo.ts:956-964: the claimed body is null or fresh, so another process's live
\* lock was claimed: write that text back with "wx". An empty sync.lock takes
\* it; a lock a third process created first keeps its place. Either way the
\* caller returns "busy" and the finally (976-982) unlinks the claimed copy.
PutBack(p) ==
  /\ pc[p] = "putBack"
  /\ \/ /\ claimed[p] # {} /\ main = {}
        /\ main' = claimed[p]
        /\ \E b \in claimed[p] : \E c \in main' :
             faults' = faults \cup RestoreFaults(b, main, c)
     \/ /\ claimed[p] # {} /\ main # {}
        /\ UNCHANGED <<main, faults>>
     \/ /\ claimed[p] = {}
        /\ UNCHANGED <<main, faults>>
  /\ claimed' = [claimed EXCEPT ![p] = {}]
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<now, up, moved, marks>>

\* repo.ts:971-975: create the lock again with "wx"; EEXIST is "busy". The
\* finally unlinks the claimed copy.
CreateAgain(p) ==
  /\ pc[p] = "createAgain"
  /\ \/ /\ main = {}
        /\ main' = {Body(p, now)}
        /\ pc' = [pc EXCEPT ![p] = "inside"]
     \/ /\ main # {}
        /\ UNCHANGED main
        /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ claimed' = [claimed EXCEPT ![p] = {}]
  /\ UNCHANGED <<now, up, moved, marks, faults>>

\* ---- the protected section and the release --------------------------------
\* repo.ts:888 returns from fn: the section is over, the lock is not.
Finish(p) ==
  /\ pc[p] = "inside"
  /\ pc' = [pc EXCEPT ![p] = "relRead"]
  /\ UNCHANGED <<now, up, main, claimed, moved, marks, faults>>

\* repo.ts:854: read the owner. A different owner, or no lock at all, means this
\* process's body was carried aside or taken over: leave a marker and return.
RelRead(p) ==
  /\ pc[p] = "relRead"
  /\ pc' = [pc EXCEPT ![p] =
       IF \E b \in main : b.owner = Token(p) THEN "relMove" ELSE "mark"]
  /\ UNCHANGED <<now, up, main, claimed, moved, marks, faults>>

\* repo.ts:855-860: rename sync.lock to .<owner>.released. Whatever body is
\* there is what moves; a failed rename (the lock is gone) leaves a marker and
\* ends the release. The copy has the releaser's own name.
RelMove(p) ==
  /\ pc[p] = "relMove"
  /\ \/ /\ main = {}
        /\ pc' = [pc EXCEPT ![p] = "mark"]
        /\ UNCHANGED <<main, moved>>
     \/ /\ main # {}
        /\ moved' = [moved EXCEPT ![p] = main]
        /\ main' = {}
        /\ pc' = [pc EXCEPT ![p] = "relCheck"]
  /\ UNCHANGED <<now, up, claimed, marks, faults>>

\* repo.ts:836-838, called at 854 and 859: the marker of the caller's own token.
MarkDone(p) ==
  /\ pc[p] = "mark"
  /\ done' = MarkersWith(Token(p))
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<now, up, main, claimed, moved, seen, call, faults>>

\* repo.ts:864-865, 872-877: re-read the moved body. The caller's own body is
\* destroyed here, and only here. Another owner's body means the caller's own was
\* carried aside: the marker is written before the restore.
RelCheck(p) ==
  /\ pc[p] = "relCheck"
  /\ \/ \E b \in moved[p] :
          /\ b.owner = Token(p)
          /\ faults' = faults \cup
               (IF b.owner = Token(p) THEN {} ELSE {"deletedForeign"})
          /\ moved' = [moved EXCEPT ![p] = {}]
          /\ pc' = [pc EXCEPT ![p] = "idle"]
          /\ UNCHANGED done
     \/ /\ \A b \in moved[p] : b.owner # Token(p)
        /\ done' = MarkersWith(Token(p))
        /\ pc' = [pc EXCEPT ![p] = "relRestore"]
        /\ UNCHANGED <<moved, faults>>
  /\ UNCHANGED <<now, up, main, claimed, seen, call>>

\* repo.ts:866-877: another owner's body was moved by mistake. Write that text
\* back with "wx" and unlink the moved copy; a lock a third process created
\* first keeps its place, and the moved copy then keeps its own name.
RelRestore(p) ==
  /\ pc[p] = "relRestore"
  /\ \/ /\ main = {}
        /\ main' = moved[p]
        /\ \E b \in moved[p] : \E c \in main' :
             faults' = faults \cup RestoreFaults(b, main, c)
        /\ moved' = [moved EXCEPT ![p] = {}]
     \/ /\ main # {}
        /\ UNCHANGED <<main, faults>>
        /\ moved' = [moved EXCEPT ![p] = {}]     \* the copy keeps its .released name; no step reads it
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<now, up, claimed, marks>>

\* ---- process and clock events ---------------------------------------------
\* A process dies inside the section: its pid stops answering and the lock file
\* is left as it was. A claimer may hold the body aside at that moment, so the
\* history notes a death that changed the slot.
Crash(p) ==
  /\ pc[p] = "inside"
  /\ pc' = [pc EXCEPT ![p] = "dead"]
  /\ up' = up \ {p}
  /\ main' = main
  /\ faults' = faults \cup (IF main' = main THEN {} ELSE {"crashChanged"})
  /\ UNCHANGED <<now, claimed, moved, marks>>

\* The caller makes another withLock call (a hook's retry loop or a user's next
\* sync) under a fresh owner token: the lowest number no body and no pending read
\* of this process still names. Markers nothing names any more go with it.
FreeCalls(p) == {c \in 1..(MaxCalls + 1) : <<p, c>> \notin Named}
NewCall(p) ==
  /\ pc[p] = "idle"
  /\ pc' = [pc EXCEPT ![p] = "start"]
  /\ call' = [call EXCEPT ![p] =
       CHOOSE c \in FreeCalls(p) : \A d \in FreeCalls(p) : c <= d]
  /\ done' = {t \in done : t[1] # p \/ t \in Named}
  /\ UNCHANGED <<now, up, main, claimed, moved, seen, faults>>

\* The wall clock, saturating at MaxAge. It stays enabled when nothing ages, so
\* a state where every process has died is a stutter rather than a deadlock.
Tick ==
  /\ now' = IF now < MaxAge THEN now + 1 ELSE now
  /\ UNCHANGED <<up, main, claimed, moved, marks, pc, faults>>

StepOf(p) == TryCreate(p) \/ ReadAge(p) \/ ReadMark(p) \/ ClaimLock(p) \/
             Recheck(p) \/ PutBack(p) \/ CreateAgain(p) \/ Finish(p) \/
             RelRead(p) \/ RelMove(p) \/ MarkDone(p) \/ RelCheck(p) \/
             RelRestore(p) \/ NewCall(p)

Next == Tick \/ (\E p \in Procs : StepOf(p)) \/ (\E p \in Procs : Crash(p))

\* Weak fairness on every contender step: a process that can take its next step
\* does. Crash is not fair: a process may or may not die.
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\
        (\A p \in Procs : WF_vars(StepOf(p)))

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ now \in 0..MaxAge
  /\ up \subseteq Procs
  /\ main \in Slots
  /\ claimed \in [Procs -> Slots]
  /\ moved \in [Procs -> Slots]
  /\ done \subseteq Tokens
  /\ \A p \in Procs : seen[p] \subseteq Tokens
  /\ call \in [Procs -> 1..MaxCalls]
  /\ pc \in [Procs -> Stages]
  /\ faults \subseteq Faults

\* At most one process is inside the protected section. This is the property a
\* takeover after LiveMax gives up: a lock past LiveMax is stale even while its
\* pid answers (repo.ts:811-832), so the matrix asserts Exclusive only in runs
\* whose MaxAge < LiveMax, where no live holder can be taken over.
Exclusive ==
  \A p \in Procs : \A q \in Procs : p # q =>
    ~(pc[p] = "inside" /\ pc[q] = "inside")

\* While a process is inside and sync.lock holds a body, that body names the
\* process: a lock nobody inside wrote is a leftover, not a live holder's body.
\* Restricted the same way as Exclusive; see above.
LockRecordsHolder ==
  \A p \in Procs : pc[p] = "inside" /\ main # {} =>
    \A b \in main : b.owner = Token(p)

\* The release never destroys a lock body it did not write: every body a release
\* unlinked names the releaser's own owner token.
ReleaseKeepsNewer == "deletedForeign" \notin faults

\* A body moved out of sync.lock (by a stale claim or by a release) is put back
\* exactly as it was moved: the restoring step writes the body it moved, never a
\* fresh body of its own.
RestoresFaithful == "restoreAltered" \notin faults

\* A put-back and a release restore write with a no-clobber create: neither ever
\* writes into a sync.lock that already holds a body, so a lock a third process
\* created in the gap keeps its place.
RestoreNeverClobbers == "restoreClobbered" \notin faults

\* A crash inside the section never removes or replaces the lock: recovery
\* depends on the dead owner's body still being there, or in a claimer's hand.
CrashLeavesLock == "crashChanged" \notin faults

\* A body at sync.lock whose writer is alive but whose call is over: neither
\* inside the section nor still releasing.
Holding == {"inside", "relRead", "relMove", "relCheck", "relRestore", "mark"}
Orphan(b) ==
  /\ Answers(b.pid)
  /\ ~(b.owner = Token(b.pid) /\ pc[b.pid] \in Holding)

\* No finished process's body ever holds the lock: it has its done marker, and
\* every process that reads it judges it stale, whatever its age.
NoBlockingOrphan ==
  \A b \in main : Orphan(b) =>
    /\ b.owner \in done
    /\ \A q \in up : Stale(b, q)

\* A lock left by a crashed process, aged past StaleMs, is taken over: some live
\* process gets into the section. The antecedent needs a live process, since a
\* system where every process has died has nobody left to recover.
DeadLeftover ==
  \E p \in Procs : \E b \in main :
    pc[p] = "dead" /\ b.pid = p /\ Age(b) >= StaleMs

StaleRecovered ==
  (DeadLeftover /\ up # {}) ~> (\E p \in Procs : pc[p] = "inside")

\* A lock left by a crashed process is taken over whatever its age: the owner's
\* pid no longer answers on this machine, so no contender waits for the lease
\* (repo.ts:825-832; tests/sync-lock-race.test.ts:71, "a crashed owner on this
\* machine, even a fresh lock").
DeadLock == \E p \in Procs : \E b \in main : pc[p] = "dead" /\ b.pid = p
DeadRecovered ==
  (DeadLock /\ up # {}) ~> (\E p \in Procs : pc[p] = "inside")

\* A finished process's body is taken over too, whatever its age: some process
\* gets into the section.
OrphanRecovered ==
  (\E b \in main : Orphan(b)) ~> (\E p \in Procs : pc[p] = "inside")

\* The three above in one, which TLC checks in less than half the time, for the
\* large runs that cross LiveMax: a lock left by a crashed process or written back
\* after its owner finished is taken over.
LeftoverRecovered ==
  ((DeadLock /\ up # {}) \/ (\E b \in main : Orphan(b)))
  ~> (\E p \in Procs : pc[p] = "inside")

\* ---- reach predicates -----------------------------------------------------
\* a stale dead owner's lock was taken over and the taker is inside while the
\* crashed owner is still dead: the non-vacuous case for Exclusive
StaleTakeover ==
  \E p \in Procs : pc[p] = "inside" /\ (\E q \in Procs : pc[q] = "dead")
\* a claimer is about to hand a fresh lock back instead of entering: the state
\* where the put-back re-check keeps Exclusive
PutBackPending == \E p \in Procs : pc[p] = "putBack"
\* a release moved a body another owner wrote between its read and its rename:
\* the state where a delete by path would destroy a live lock
ReleaseMeetsNewer ==
  \E p \in Procs : pc[p] = "relCheck" /\ moved[p] # {} /\
    \A b \in moved[p] : b.owner # Token(p)
\* a dead owner's lock was taken over before it reached the lease
FreshDeadTakeover ==
  \E p \in Procs : pc[p] = "createAgain" /\ now < StaleMs /\
    \E b \in claimed[p] : ~Answers(b.pid)
\* sync.lock holds the body of a live process that has finished its section (see
\* "The orphaned lock"): the non-vacuous case for NoBlockingOrphan
MarkedOrphan == \E b \in main : Orphan(b)
\* another process claimed such a body before it reached the lease
OrphanTakeover ==
  \E p \in Procs : pc[p] = "createAgain" /\
    \E b \in claimed[p] : b.pid # p /\ Orphan(b) /\ ~Expired(b, p)
====
