---- MODULE SkillAdoption ----
(* Copyright (c) 2026 Tyler Ho
   SPDX-License-Identifier: MIT

   What this models: one adoption of one candidate skill folder, as `adopt` runs it
   (src/intake.ts:304-398) over moveDir (267-285), copyVerified (242-265) and
   writeAtomic (287-298), then createDirLink's link back at the source path
   (src/render/links.ts:656-713) and the ownership write (src/intake.ts:384-396,
   src/state.ts:56-81). Two copies of the skill exist: the source folder
   (~/.claude/skills/<name>) and the library folder (<repo>/<name> or
   <repo>/installed/<author>/<name>). Each copy is complete, absent, or part-way
   through a copy or a recursive delete; a part-way copy holds neither. The run
   re-checks the source, refuses a name the library already has, moves the folder,
   writes the policy unless the policy file changed since the caller read it, links
   the source path back into the library and records that link in the ownership
   store. The questions are whether both copies can be lost or left incomplete,
   whether a library folder that was already there can be disturbed, whether a
   policy edit made during the run is written over, and whether the ownership entry
   is claimed only for a link that exists and is never dropped without a row.

   BLOCKED ON PRODUCT BUG B3. The rollback at src/intake.ts:366 awaits
   moveDir(dest, path) and discards its result. Across filesystems that move is a
   copy back followed by a removal of the library folder, and when the removal
   stops part-way moveDir returns "source_left" instead of throwing. adopt then
   reports that the skill "was left where it is" (370-371) while part of it is still
   in the library. The model has that branch, gated by the failure token
   rollbackRemove, and RollbackRestores fails on it with CrossDevice=TRUE
   Fail={"policyWrite","rollbackRemove"}. The property is right and stays as it is;
   no matrix run injects rollbackRemove until adopt checks that result.
   SkillAdoption.matrix carries the failing run as a comment.

   Sources followed:
     src/intake.ts:58-64        isSkillDir: lstat(dir).isDirectory() and
                                lstat(dir/SKILL.md).isFile(); any throw is FALSE
     src/intake.ts:103-105      settled: the newest mtime under the folder is at
                                least SETTLE_MS (10 min) old
     src/intake.ts:114-128      userScopeTracked: a folder whose git toplevel is not
                                the policy repo and that git tracks reads "tracked";
                                a git that cannot answer reads "failed"
     src/intake.ts:161-199      scanIntake's user-root loop: unsafe name (169-172),
                                unsettled (173), tracked (174-175, skipped with no
                                candidate and no row), a failed tracked check
                                (176-182, a tracked_check_failed row and no
                                candidate), library collision (183-189), nested repo
                                (190-193), then kind adopt (194)
     src/intake.ts:242-265      copyVerified: cp recursive with errorOnExist and
                                force:false into <to>.enplace-copy-<pid>.tmp, then a
                                name:size listing comparison against that copy, then
                                replaceFile(tmp, to), a rename: the destination is
                                only ever touched by the rename, and a throw removes
                                only the copy
     src/intake.ts:267-285      moveDir: mkdir(dirname(to)), rename (atomic), or on
                                EXDEV copyVerified(from, to) then remove(from), whose
                                failure is the "source_left" result
     src/intake.ts:287-298      writeAtomic: write a tmp file then replace the
                                policy with it, removing the tmp on a throw or when
                                the replace gave up
     src/intake.ts:307-319      adopt's early refusals and the collision guard
                                library.has(name) || existsSync(dest)
     src/intake.ts:321-332      the entry is built and parsed
     src/intake.ts:334-342      the ownership state is loaded when a link back is
                                wanted; a throw refuses state_unreadable
     src/intake.ts:343-349      the source is re-checked with isSkillDir and settled
                                and refused as adopt_changed
     src/intake.ts:351-356      a moveDir throw is refused as adopt_failed
     src/intake.ts:358-372      policyUnchanged, then writeAtomic (361); a changed
                                policy or a throw rolls moveDir(dest, path) back
                                (364-366), and when that also fails the row names
                                the destination (368); otherwise the row is
                                policy_changed_during_sync (370) or adopt_failed
                                (371)
     src/intake.ts:374-383      the changed rows, the source_left return that skips
                                the link entirely, and the linkBack: false return
     src/intake.ts:384-396      createDirLink, a stray_link row per leftover, a
                                link_back_failed row on failure, else
                                state.links[linkKey(path)] = dest then saveState
     src/render/links.ts:656-713  createDirLink: symlink then junction, mv of the tmp
                                name into place, bak restore, leftovers when an
                                unlink fails
     src/render/links.ts:759-764  applyLinks claims state.links only after a kind that
                                is not "failed"
     src/state.ts:56-81          saveState: storeBlock refuses a tracked store, then a
                                tmp write and rename
     src/fsedit.ts:156          storeBlock
     src/commands/skills.ts:114-147  `enplace adopt` repeats the tracked check and
                                passes settle:false and its own beforeWrite
     src/commands/change.ts:128  mutate takes the lock, so that command is
                                serialized too
     src/install.ts:219-234     ensureBundledSkill: adopt with settle:false and
                                linkBack:false, under the sync's lock
     src/sync.ts:311-312,527-563  sync holds the lock across the whole intake stage,
                                and every adopt call in one run shares one State
                                object and the beforeWrite check policyChangedOnDisk
                                (549)

   Variables:
     pc        the run's stage: scan, guard, recheck, move, sourceRemove (the tail of
               moveDir's EXDEV branch), policy, rollback, link, claim, then the
               terminal done, refused, skipped or crashed
     src       the source folder: complete, partial (a recursive delete stopped
               part-way), absent
     dest      the library folder: absent, complete, foreign (a folder that was
               already there), or partial - a state only a planted mutation reaches,
               since the copy publishes by an atomic rename and never leaves one
     probe     what isSkillDir + settled would answer now: ok, notdir, fresh
     foreign   history: a folder that stood at dest before this run moved anything
     policy    the policy file's text class: old (the text the caller read),
               new (with this skill's entry) or edited (changed by someone else
               since the caller read it)
     cause     why the run is rolling the move back: none, write (the policy write
               threw) or changed (the policy file had changed)
     linkAt    the source path after the move: none, ok (the link), failed
     moveOut   moveDir's result: none, moved, source_left
     changed   the run reports the adoption as changed (the two rows at 374-377)
     needs     the reason codes the run returns in needsYou
     store     the ownership entries on disk, as skill ids
     other     a second adoption of a different skill in the same run: idle or done

   Assumptions:
   - Content classes, not bytes. Every comparison in the code is a whole-folder test
     (isSkillDir, the name:size listing, the rename), so a folder is complete,
     partial or absent and nothing here counts files.
   - One run. sync holds the lock across the intake stage (src/sync.ts:311-312), and
     `enplace adopt` takes the same lock (src/commands/change.ts:128), so two runs
     never interleave. A run's steps are atomic and the process may die between any
     two of them (CrashAt).
   - The ownership store is a set of skill ids with an atomic read-modify-write, which
     is what the lock gives adopt's loadState (338) and saveState (391). Two adoptions
     in one sync run share one State object (src/sync.ts:549 passes the same `state`),
     so their claims add up. The destination each entry points at is not modelled
     because nothing in this run reads it back.
   - Trackedness is settled at scan time: scanIntake drops a tracked folder (175),
     reports one it could not check (176-182), and the `enplace adopt` CLI refuses
     both (src/commands/skills.ts:114-122), while adopt's own re-check (343-349) asks
     only isSkillDir and settled, so a folder that becomes tracked inside the run is
     not modelled.
   - Races names the environment events a run may see: the source replaced by a
     symlink or losing SKILL.md (sourceSymlink), a fresh write under the source
     (sourceWrite), a library folder for the name appearing (destFolder), and the
     policy file edited by the user or another tool (policyEdit). The first two can
     land only before the re-check, the third only after the scan, and the fourth
     at any point before the policy step, which are the windows the code checks in.
     No fairness is claimed on them.
   - WantsLink is the caller's choice: sync and `enplace adopt` want the source path
     linked back, the bundled skill's placement (src/install.ts:227) does not, and
     then no ownership state is loaded or written.
   - Fail names the failures injected into one run, CrashAt the stages that crash.
     Both are finite, so a run always terminates; the model checks safety only, and
     every terminal state stutters rather than enabling another step.
   - `adopt_failed_at_dest` is a model token for the row at 368: the code returns
     reason_code adopt_failed there too, and the model separates it only because the
     action text names the destination folder.

   Not modelled:
   - a change to the source after the re-check (343-349) and before the rename: the
     rename moves whatever is at the path, symlink or not.
   - a policy edit between the check at 361 and writeAtomic's rename. The check and
     the write are one step here. On Windows a retried rename asks again
     (FileReplace covers that); on macOS and Linux an edit in that gap is written
     over.
   - a rename onto an existing empty directory: POSIX rename replaces it, so only a
     non-empty destination folder is modelled as the ENOTEMPTY refusal.
   - a rename that fails with a non-EXDEV error is modelled only on the rename branch
     (Fail = {"rename"}); the EXDEV branch is the copy path.
   - createDirLink's bak/restore machinery: only made, failed and leftovers matter to
     the properties, so the symlink-then-junction attempts and the bak dance are one
     step.
   - the policy text itself: parse errors and a throwing setReach refuse before the
     move (321-332), so only the old/new/edited class of the file is modelled.
   - linkKey's dirname realpath normalisation, so two source roots that differ only by
     a symlinked parent are distinct keys here.
   - a crash between createDirLink (384) and saveState (391) leaves a link nothing
     owns; the next scan skips the path because realSkillDirs' lstat sees a symlink,
     and render then reports a collision. The crash windows are reach witnesses here,
     not a recovery protocol.
   - settle:false, which the `enplace adopt` and bundled-skill callers pass: the
     re-check then asks isSkillDir alone, so the sourceWrite race does not apply to
     them.
*)
EXTENDS Naturals, FiniteSets

\* CrossDevice: FALSE is the atomic rename, TRUE is moveDir's EXDEV copy path
\* Fail: the failures injected into this run
\* CrashAt: the stages at which the process may die
\* Races: the environment events this run may see
\* TrackedSource: what the scan's tracked check answers for the folder: "untracked",
\*   "tracked" (scanIntake drops it) or "failed" (it reports a row and drops it)
\* TwoSkills: a second adoption of a different skill shares the run and the store
\* WantsLink: the caller wants the source path linked back to the library
CONSTANTS CrossDevice, Fail, CrashAt, Races, TrackedSource, TwoSkills, WantsLink

Skills == {"s1", "s2"}
Stages == {"scan", "guard", "recheck", "move", "sourceRemove", "policy",
           "rollback", "link", "claim", "done", "refused", "skipped", "crashed"}
Terminals == {"done", "refused", "skipped", "crashed"}
SrcStates == {"complete", "partial", "absent"}
DestStates == {"absent", "partial", "complete", "foreign"}
Probes == {"ok", "notdir", "fresh"}
LinkStates == {"none", "ok", "failed"}
Moves == {"none", "moved", "source_left"}
Texts == {"old", "new", "edited"}
Causes == {"none", "write", "changed"}
TrackedAnswers == {"untracked", "tracked", "failed"}
FailTokens == {"rename", "copy", "sourceRemove", "stateRead", "policyWrite",
               "rollback", "rollbackRemove", "link", "stray", "ownBlocked",
               "ownSave"}
RaceTokens == {"sourceSymlink", "sourceWrite", "destFolder", "policyEdit"}
NeedsKinds == {"collision", "adopt_changed", "adopt_failed",
               "adopt_failed_at_dest", "source_cleanup_incomplete",
               "stray_link", "link_back_failed", "state_blocked",
               "state_save_failed", "state_unreadable",
               "policy_changed_during_sync", "tracked_check_failed"}
SaveKinds == {"state_blocked", "state_save_failed"}

VARIABLES pc, src, dest, probe, foreign, policy, linkAt, moveOut, changed, needs,
          store, other, cause

files == <<src, dest, policy, linkAt>>
owner == <<store, other>>
vars == <<pc, probe, moveOut, changed, needs, files, foreign, owner, cause>>

Init ==
  /\ pc = "scan"
  /\ src = "complete"
  /\ dest = "absent"
  /\ probe = "ok"
  /\ foreign = FALSE
  /\ policy = "old"
  /\ linkAt = "none"
  /\ moveOut = "none"
  /\ changed = FALSE
  /\ needs = {}
  /\ store = {}
  /\ other = "idle"
  /\ cause = "none"

\* ---- guards shared by several steps ---------------------------------------
\* the source path still holds a readable skill: the folder itself, or the link to
\* the library once the link back exists
HoldsSkill == src = "complete" \/ linkAt = "ok"
\* a run that returned to its caller, so its rows and its flags are final
Finished == pc \in {"done", "refused"}
\* the two rows a refused ownership save produces (state.ts:58, intake.ts:391-394)
SaveReported == needs \cap SaveKinds # {}

\* ---- one run --------------------------------------------------------------
\* scanIntake's user-root loop (161-199). A tracked folder is skipped outright: no
\* candidate, so no adopt and no row (174-175). A folder the check could not answer
\* for is skipped too, with a tracked_check_failed row (176-182).
Scan ==
  /\ pc = "scan"
  /\ pc' = IF TrackedSource = "untracked" THEN "guard" ELSE "skipped"
  /\ needs' = IF TrackedSource = "failed" THEN needs \cup {"tracked_check_failed"} ELSE needs
  /\ UNCHANGED <<probe, moveOut, changed, files, foreign, owner, cause>>

\* the user replaces the source folder with a symlink, or drops its SKILL.md, after
\* the scan: isSkillDir (58-64) now reads FALSE.
SourceSymlinked ==
  /\ "sourceSymlink" \in Races
  /\ pc = "guard"
  /\ probe = "ok"
  /\ probe' = "notdir"
  /\ UNCHANGED <<pc, moveOut, changed, needs, files, foreign, owner, cause>>

\* a fresh write under the source after the scan: settled (103-105) now reads FALSE.
SourceWritten ==
  /\ "sourceWrite" \in Races
  /\ pc = "guard"
  /\ probe = "ok"
  /\ probe' = "fresh"
  /\ UNCHANGED <<pc, moveOut, changed, needs, files, foreign, owner, cause>>

\* a library folder for the name appears after the scan (another sync, a git pull, a
\* hand copy). Before the guard it is the collision at 316-319; after it, existsSync
\* is never asked again.
DestAppears ==
  /\ "destFolder" \in Races
  /\ pc \in {"guard", "recheck"}
  /\ dest = "absent"
  /\ dest' = "foreign"
  /\ foreign' = TRUE
  /\ UNCHANGED <<pc, probe, moveOut, changed, needs, src, policy, linkAt, owner, cause>>

\* the user, or another tool, edits enplace.toml after the caller read it and
\* before this adoption writes it (the window policyChangedOnDisk watches,
\* src/sync.ts:487-496, 549).
PolicyEdited ==
  /\ "policyEdit" \in Races
  /\ pc \in {"guard", "recheck", "move", "sourceRemove", "policy"}
  /\ policy = "old"
  /\ policy' = "edited"
  /\ UNCHANGED <<pc, probe, moveOut, changed, needs, src, dest, linkAt, foreign, owner, cause>>

\* the collision guard at 316-319 refuses a destination that is already there.
Guard ==
  /\ pc = "guard"
  /\ dest = "foreign"
  /\ pc' = "refused"
  /\ needs' = needs \cup {"collision"}
  /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed,
                 owner, cause>>

GuardClear ==
  /\ pc = "guard"
  /\ dest = "absent"
  /\ pc' = "recheck"
  /\ UNCHANGED <<files, probe, foreign, moveOut, changed, needs, owner, cause>>

\* 334-342: the ownership state is loaded before anything moves, and only when a
\* link back is wanted. A state file that cannot be read refuses the adoption.
StateLoadedAt == "recheck"
StateUnreadable ==
  /\ pc = StateLoadedAt
  /\ WantsLink
  /\ "stateRead" \in Fail
  /\ pc' = "refused"
  /\ needs' = needs \cup {"state_unreadable"}
  /\ UNCHANGED <<files, probe, foreign, moveOut, changed, owner, cause>>
StateLoaded == StateLoadedAt # "recheck" \/ ~WantsLink \/ "stateRead" \notin Fail

\* the re-check at 343-349: isSkillDir and settled both pass.
RecheckClear ==
  /\ pc = "recheck"
  /\ StateLoaded
  /\ probe = "ok"
  /\ pc' = "move"
  /\ UNCHANGED <<files, probe, foreign, moveOut, changed, needs, owner, cause>>

\* 344-349: either check failing is adopt_changed, and the folder is left alone.
RecheckChanged ==
  /\ pc = "recheck"
  /\ StateLoaded
  /\ probe # "ok"
  /\ pc' = "refused"
  /\ needs' = needs \cup {"adopt_changed"}
  /\ UNCHANGED <<files, probe, foreign, moveOut, changed, owner, cause>>

\* moveDir (267-285) on one filesystem: rename is atomic, so the source and the
\* destination swap in one step. Onto a folder that is already there the rename
\* fails with ENOTEMPTY and adopt refuses adopt_failed, leaving both alone
\* (351-356). A rename with any other error is the same refusal.
MoveRename ==
  /\ ~CrossDevice
  /\ pc = "move"
  /\ \/ /\ "rename" \in Fail
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<files, probe, foreign, moveOut, changed, owner, cause>>
     \/ /\ "rename" \notin Fail
        /\ dest = "foreign"
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<files, probe, foreign, moveOut, changed, owner, cause>>
     \/ /\ "rename" \notin Fail
        /\ dest = "absent"
        /\ src' = "absent"
        /\ dest' = "complete"
        /\ moveOut' = "moved"
        /\ pc' = "policy"
        /\ UNCHANGED <<probe, foreign, policy, linkAt, changed, needs, owner, cause>>

\* moveDir's EXDEV branch (275-284): copyVerified(from, to) copies into
\* <to>.enplace-copy-<pid>.tmp, compares the copy's listing with the source, and only
\* then renames the copy into place (242-265), after which the source removal runs. The
\* destination is therefore touched by that one atomic rename and nothing else: a folder
\* standing there when the rename runs makes it fail (ENOTEMPTY, or ENOTDIR for a file)
\* and is left as it is, a copy that fails or does not verify is removed under its own
\* temp name, and only an empty folder is replaced. Nothing removes a published folder.
MoveCopy ==
  /\ CrossDevice
  /\ pc = "move"
  /\ \/ /\ dest # "absent"
        \* the rename refuses a destination that is already there, whenever it appeared;
        \* the copy's own temp is removed and adopt refuses adopt_failed
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, owner, cause>>
     \/ /\ dest = "absent"
        /\ "copy" \in Fail
        \* the copy stops part-way or does not verify: only the temp is removed and the
        \* destination was never created, so the source is untouched
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<src, probe, foreign, policy, linkAt, moveOut, changed, owner, cause, dest>>
     \/ /\ dest = "absent"
        /\ "copy" \notin Fail
        \* the listing comparison passed and the rename publishes the whole skill in one
        \* step, with the source still there
        /\ dest' = "complete"
        /\ pc' = "sourceRemove"
        /\ UNCHANGED <<src, probe, foreign, policy, linkAt, moveOut, changed, needs,
                       owner, cause>>

\* the tail of moveDir's EXDEV branch (278-283): the recursive delete of the source
\* can stop part-way, which moveDir reports as source_left.
SourceRemove ==
  /\ pc = "sourceRemove"
  /\ \/ /\ "sourceRemove" \in Fail
        /\ src' = "partial"
        /\ moveOut' = "source_left"
     \/ /\ "sourceRemove" \notin Fail
        /\ src' = "absent"
        /\ moveOut' = "moved"
  /\ pc' = "policy"
  /\ UNCHANGED <<dest, probe, foreign, policy, linkAt, changed, needs, owner, cause>>

\* 359-361: policyUnchanged is asked first, and a policy that changed since the
\* caller read it is never written.
Unedited == policy = "old"

\* writeAtomic (287-298) over the policy file, then the changed rows (374-383). A
\* failed write leaves the old text; the caller rolls back from stage rollback.
WritePolicy ==
  /\ pc = "policy"
  /\ Unedited
  /\ "policyWrite" \notin Fail
  /\ policy' = "new"
  /\ changed' = TRUE
  /\ \/ /\ moveOut = "source_left"
        \* 379-382: the source was only partly removed, so the run reports the
        \* cleanup and returns before any link is made
        /\ pc' = "done"
        /\ needs' = needs \cup {"source_cleanup_incomplete"}
     \/ /\ moveOut = "moved"
        \* 383: a caller that wants no link back is done here
        /\ pc' = IF WantsLink THEN "link" ELSE "done"
        /\ UNCHANGED needs
  /\ UNCHANGED <<src, dest, probe, foreign, linkAt, moveOut, owner, cause>>

WritePolicyFails ==
  /\ pc = "policy"
  /\ Unedited
  /\ "policyWrite" \in Fail
  /\ pc' = "rollback"
  /\ cause' = "write"
  /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, needs,
                 owner>>

\* 361: the policy file changed since the caller read it. Nothing is written over
\* the edit, and the move is rolled back like a failed write.
PolicyChanged ==
  /\ pc = "policy"
  /\ ~Unedited
  /\ pc' = "rollback"
  /\ cause' = "changed"
  /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, needs,
                 owner>>

\* 362-372. A source_left move is not rolled back at all (365); a destination that
\* will not move back is reported with the destination path in the row (368). A
\* move that came back is reported by its cause: policy_changed_during_sync (370)
\* or adopt_failed (371).
BackRow == IF cause = "changed" THEN "policy_changed_during_sync" ELSE "adopt_failed"
Rollback ==
  /\ pc = "rollback"
  /\ \/ /\ moveOut = "source_left"
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed_at_dest"}
        /\ UNCHANGED <<src, dest, moveOut, probe, foreign, policy, linkAt,
                       changed, owner, cause>>
     \/ /\ moveOut = "moved"
        /\ "rollback" \in Fail
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed_at_dest"}
        /\ UNCHANGED <<src, dest, moveOut, probe, foreign, policy, linkAt,
                       changed, owner, cause>>
     \/ /\ moveOut = "moved"
        /\ "rollback" \notin Fail
        /\ ~(CrossDevice /\ "rollbackRemove" \in Fail)
        /\ src' = "complete"
        /\ dest' = "absent"
        /\ pc' = "refused"
        /\ needs' = needs \cup {BackRow}
        /\ UNCHANGED <<moveOut, probe, foreign, policy, linkAt, changed, owner, cause>>
     \/ /\ moveOut = "moved"
        /\ "rollback" \notin Fail
        \* B3 (see the header): across filesystems the move back is a copy and a
        \* removal (275-284). The copy landed, the removal of the library folder
        \* stopped part-way, moveDir returned "source_left", and 366 discards it.
        /\ CrossDevice /\ "rollbackRemove" \in Fail
        /\ src' = "complete"
        /\ dest' = "partial"
        /\ pc' = "refused"
        /\ needs' = needs \cup {BackRow}
        /\ UNCHANGED <<moveOut, probe, foreign, policy, linkAt, changed, owner, cause>>

\* createDirLink (src/render/links.ts:656-713) at the source path, then the rows it
\* produces (384-387). A failed link never reaches the ownership write.
LinkBack ==
  /\ pc = "link"
  /\ \/ /\ "link" \in Fail
        /\ linkAt' = "failed"
        /\ pc' = "done"
        /\ needs' = needs \cup {"link_back_failed"} \cup
                    (IF "stray" \in Fail THEN {"stray_link"} ELSE {})
        /\ UNCHANGED <<src, dest, probe, foreign, policy, moveOut, changed, store,
                       other, cause>>
     \/ /\ "link" \notin Fail
        /\ linkAt' = "ok"
        /\ pc' = "claim"
        /\ needs' = needs \cup (IF "stray" \in Fail THEN {"stray_link"} ELSE {})
        /\ UNCHANGED <<src, dest, probe, foreign, policy, moveOut, changed, store,
                       other, cause>>

\* state.links[linkKey(path)] = dest then saveState (389-395, src/state.ts:56-81).
\* storeBlock refuses a store git tracks; the write itself can throw.
Claim ==
  /\ pc = "claim"
  /\ \/ /\ "ownBlocked" \in Fail
        /\ pc' = "done"
        /\ needs' = needs \cup {"state_blocked"}
        /\ UNCHANGED <<store, other, src, dest, probe, foreign, policy, linkAt,
                       moveOut, changed, cause>>
     \/ /\ "ownBlocked" \notin Fail
        /\ "ownSave" \in Fail
        /\ pc' = "done"
        /\ needs' = needs \cup {"state_save_failed"}
        /\ UNCHANGED <<store, other, src, dest, probe, foreign, policy, linkAt,
                       moveOut, changed, cause>>
     \/ /\ "ownBlocked" \notin Fail
        /\ "ownSave" \notin Fail
        /\ store' = store \cup {"s1"}
        /\ pc' = "done"
        /\ UNCHANGED <<needs, other, src, dest, probe, foreign, policy, linkAt,
                       moveOut, changed, cause>>

\* the process dies between two steps. A crash reports nothing, so pc is the only
\* trace of where the run stopped.
Crash ==
  /\ pc \in CrashAt
  /\ pc \notin Terminals
  /\ pc' = "crashed"
  /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, needs,
                 owner, cause>>

\* a second adoption of a different skill in the same run (src/sync.ts:549 shares one
\* State object): only its ownership write is modelled, because the store is all the
\* two share.
OtherClaim ==
  /\ TwoSkills
  /\ other = "idle"
  /\ other' = "done"
  /\ store' = store \cup {"s2"}
  /\ UNCHANGED <<pc, src, dest, probe, foreign, policy, linkAt, moveOut, changed,
                 needs, cause>>

\* a run that has returned or died does nothing else
Stutter ==
  /\ pc \in Terminals
  /\ UNCHANGED vars

Next == Scan \/ SourceSymlinked \/ SourceWritten \/ DestAppears \/ PolicyEdited \/
        Guard \/ GuardClear \/ StateUnreadable \/ RecheckClear \/ RecheckChanged \/
        MoveRename \/ MoveCopy \/ SourceRemove \/ WritePolicy \/ WritePolicyFails \/
        PolicyChanged \/ Rollback \/ LinkBack \/ Claim \/ Crash \/ OtherClaim \/
        Stutter

\* No fairness: every property below is a safety property, and a terminal state
\* stutters so TLC has no deadlock to report.
Spec == Init /\ [][Next]_vars

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages
  /\ src \in SrcStates
  /\ dest \in DestStates
  /\ probe \in Probes
  /\ foreign \in BOOLEAN
  /\ policy \in Texts
  /\ linkAt \in LinkStates
  /\ moveOut \in Moves
  /\ changed \in BOOLEAN
  /\ needs \subseteq NeedsKinds
  /\ store \subseteq Skills
  /\ other \in {"idle", "done"}
  /\ cause \in Causes
  /\ CrossDevice \in BOOLEAN
  /\ Fail \subseteq FailTokens
  /\ CrashAt \subseteq Stages
  /\ Races \subseteq RaceTokens
  /\ TrackedSource \in TrackedAnswers
  /\ TwoSkills \in BOOLEAN
  /\ WantsLink \in BOOLEAN

\* 1. Given the source held the skill when the run started, at every step and after
\* every crash one of the two copies holds the whole skill. A part-way copy counts as
\* neither.
NoBothCopiesLost == HoldsSkill \/ dest = "complete"

\* 2. The source leaves the user root only after the destination holds a verified
\* copy: copyVerified's listing comparison (258-259) runs before remove(from) (279),
\* and the rename (273) moves the folder in one step.
CopyVerifiedBeforeSourceRemoval == src # "complete" => dest = "complete"

\* 3. A folder that already stood in the library is never overwritten or removed: the
\* guard refuses it (316-319), the move refuses a destination it did not make, and the
\* copy only ever publishes by renaming over a name nothing else holds (252-260).
DestinationNeverOverwritten == foreign = FALSE \/ dest = "foreign"

\* 4. A source folder git tracks, or one git could not answer for, never leaves the
\* user root: scanIntake drops it before adopt is called (174-182), and the one it
\* could not check gets a row.
TrackedSourceNotMoved ==
  /\ TrackedSource # "untracked" => /\ src = "complete"
                                    /\ dest = "absent"
                                    /\ changed = FALSE
  /\ (TrackedSource = "failed" /\ pc = "skipped") => "tracked_check_failed" \in needs

\* 5. The ownership entry exists only when the link back does: the claim is the else
\* branch of the link-failure test (386-389), and nothing in the run removes a link.
OwnershipMatchesNative == "s1" \in store => linkAt = "ok"

\* 6. A policy write that failed, or was not made because the policy had changed,
\* is not reported as a change, and either the skill is back at the source with
\* nothing left in the library or the row names the destination folder. A run
\* that backed out for a changed policy and got the skill back says so.
RollbackRestores ==
  (pc = "refused" /\ cause # "none") =>
    /\ changed = FALSE
    /\ (src = "complete" /\ dest = "absent") \/
       ("adopt_failed_at_dest" \in needs)
    /\ (cause = "changed" /\ "adopt_failed_at_dest" \notin needs) =>
         "policy_changed_during_sync" \in needs

\* 7. A run that reports the adoption as changed has the skill at the destination and
\* the policy text naming it; a refusal reports a row and changes nothing.
PolicyMatchesDisk ==
  /\ changed => /\ dest = "complete"
                /\ policy = "new"
  /\ pc = "refused" => /\ changed = FALSE
                       /\ needs # {}

\* 8. A successful link back either persists its ownership entry or reports a row; a
\* second adoption's entry is never dropped by this one.
OwnershipPersistsOrReports ==
  /\ (Finished /\ linkAt = "ok") => ("s1" \in store \/ SaveReported)
  /\ (TwoSkills /\ other = "done") => "s2" \in store

\* 9. An adoption never writes over a policy edit made after its caller read the
\* file (intake.ts:359-361; tests/policy-replace-race.test.ts): once the file has
\* been edited, it holds that edit for the rest of the run.
PolicyEditKept == [][policy = "edited" => policy' = "edited"]_vars

\* 10. An ownership state that cannot be read stops the adoption before anything
\* is moved (334-342 come before the move at 353).
StateReadFirst ==
  "state_unreadable" \in needs => (moveOut = "none" /\ src = "complete" /\ policy # "new")

\* Reach predicates.
\* the policy changed under the run, the move was rolled back and the run said so
PolicyChangeBackedOut ==
  pc = "refused" /\ cause = "changed" /\ src = "complete" /\ dest = "absent" /\
  "policy_changed_during_sync" \in needs
\* the policy changed and the rollback failed too, so the row names the destination
PolicyChangeStuck == pc = "refused" /\ cause = "changed" /\ "adopt_failed_at_dest" \in needs
\* the ownership state could not be read, so nothing moved
StateUnreadableRefused == pc = "refused" /\ "state_unreadable" \in needs
\* an adoption with no link back finished with the skill only in the library
NoLinkBackDone == pc = "done" /\ ~WantsLink /\ changed /\ linkAt = "none"
\* the scan could not check a folder and reported it
TrackedCheckFailed == pc = "skipped" /\ "tracked_check_failed" \in needs
\* moveDir took the EXDEV branch and the copy verified: the source removal is next
CopyPathTaken == pc = "sourceRemove"
\* the copy verified and the recursive source removal stopped part-way
SourceLeftAfterVerifiedCopy == moveOut = "source_left" /\ dest = "complete"
\* the policy write failed and the run has not yet rolled the move back
RollbackWindow == pc = "rollback"
\* both symlink and junction failed, so the source path stayed empty
LinkBackFailed == linkAt = "failed"
\* a library folder appeared after the guard, so the guard could not report it
CollisionAfterGuard ==
  foreign /\ pc = "refused" /\ "collision" \notin needs
\* a tracked source is dropped by the scan: no candidate, no row
TrackedSourceSkipped == TrackedSource = "tracked" /\ pc = "skipped" /\ needs = {}
\* the crash point after the move and before the policy write
CrashedAfterMove == pc = "crashed" /\ moveOut = "moved"
\* the crash point after the link and before the ownership write
CrashedAfterLink == pc = "crashed" /\ linkAt = "ok"
\* the link exists and the ownership store refused to keep it
SaveRefusedAfterLink == linkAt = "ok" /\ SaveReported
\* two adoptions in one run, both entries on disk
BothEntriesStored == store = Skills
\* the run refused the copy and the folder that stood at the destination is untouched
ForeignFolderKept == pc = "refused" /\ foreign /\ dest = "foreign"
\* both copies hold the whole skill at once
BothCopiesComplete == src = "complete" /\ dest = "complete"
====
