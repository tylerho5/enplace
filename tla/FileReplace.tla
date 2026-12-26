---- MODULE FileReplace ----
(* Copyright (c) 2026 Tyler Ho
   SPDX-License-Identifier: MIT

   What this models: one single-file replace transaction against one
   destination file, run by the one writer that holds the sync lock, against a
   concurrent external writer and an environment that may inject failures.
   Shape picks the writer:
     "edit"    editFile (src/fsedit.ts:264-308): guard, read, transform, temp
               write, chmod, hook, re-read, optional overlay step, replace.
     "store"   saveState (src/state.ts:56-81): guard, the unchanged skip, temp
               write, a replace that re-checks nothing.
     "policy"  adopt's policy write (src/intake.ts:358-361) through writeAtomic
               (287-298): no guard, the caller's changed check, temp write, a
               replace that gives up when the policy changed.
   All three publish through replaceFile / replaceFileSync
   (src/fsedit.ts:228-260): rename, and on Windows a bounded retry of a
   transient rename error with a pause and a stillCurrent re-check between
   attempts.

   The questions:
     1. Can a reader of the destination ever see a partial write?
     2. Can a publish land content derived from a read that a concurrent write
        superseded (a lost update), including after a retried rename?
     3. Does a tracked, or an unknown, guard verdict ever result in a write?
     4. Does a finished run ever leave its temp file behind?
     5. Does a replace happen when the transform asked for no change, and does
        saveState skip a write only when the file already holds the text?
     6. Can a run loop forever instead of finishing or reporting a conflict?
     7. With an overlay (EditOptions.overlay, src/overlay.ts), is a tracked
        path ever replaced while its skip-worktree flag is not set, replaced
        over a hand edit the gate never saw, or deleted?

   Sources followed:
     src/fsedit.ts:28-36          anchorDir: the nearest ancestor that exists
     src/fsedit.ts:39-47          insideRepo: a path with no .git above it
                                  cannot be tracked, so a device store's guard
                                  costs no git process
     src/fsedit.ts:50-54          pathspec: relative to the anchor, or null on
                                  unrelated roots
     src/fsedit.ts:56-62          classify: exit 0 tracked, 1 untracked, a
                                  spawn error or anything else unknown
     src/fsedit.ts:67-77,79-89    resolveWritePath and resolveWritePathSync:
                                  the file's real target, else its real parent
                                  plus the name it will get, else the path
     src/fsedit.ts:92-95          fromView: the answer from a loaded index view
     src/gitindex.ts:180-196      indexView: the view is keyed by the index
                                  file's stamp and reloaded when it moves, so
                                  each guard call still answers from a snapshot
     src/fsedit.ts:97-108         statusOf: insideRepo, anchorDir, pathspec, the
                                  index view, else ls-files --error-unmatch
     src/fsedit.ts:110-119        statusOfSync: the same check, synchronous
     src/fsedit.ts:121-125        combineStatus: tracked wins, then unknown
     src/fsedit.ts:127-146        trackedStatus and trackedStatusSync: ask about
                                  the entry and, when it differs, its resolved
                                  target, so a device store behind a symlinked
                                  folder is asked about where it physically lives
     src/fsedit.ts:156-161        storeBlock: tracked and unknown both block
     src/fsedit.ts:164-168        assertWritableStore: tracked throws
                                  TrackedPathError, unknown TrackedCheckError
     src/fsedit.ts:224-225        retryableReplace: only win32, only EPERM,
                                  EBUSY and EACCES
     src/fsedit.ts:228-243        replaceFile: rename (235); a retryable error
                                  with a delay left pauses (239) and asks
                                  stillCurrent (240), returning false when the
                                  destination moved; any other error, or one
                                  after the last delay, throws (238)
     src/fsedit.ts:245-260        replaceFileSync: the same loop, synchronous
     src/fsedit.ts:264-269        editFile: resolveWritePath (265), statusOf
                                  (266), then the refusal for tracked without an
                                  overlay (268) and for unknown (269)
     src/fsedit.ts:271-275        the attempt loop: read the current content,
                                  transform it, and return false when the
                                  result is undefined or unchanged
     src/fsedit.ts:276-282        the null transform: a tracked path throws
                                  (277), the hook runs (278), the destination is
                                  re-read with continue on a mismatch (279),
                                  then rm (280)
     src/fsedit.ts:283-290        mkdir, the temp name <path>.enplace-<pid>,
                                  stat's mode, writeFile to the temp, chmod,
                                  beforeReplace
     src/fsedit.ts:291-294        the re-read: a mismatch drops the temp and
                                  retries once
     src/fsedit.ts:295            the overlay step, after the re-read
     src/fsedit.ts:296-299        replaceFile with stillCurrent = the same
                                  re-read; false drops the temp and retries
     src/fsedit.ts:300-304        the catch around every step that can throw
                                  after the temp exists: it removes the temp
     src/fsedit.ts:307            the second mismatch is EditConflictError
     src/state.ts:35-53           loadState: the text and the file stamp read
                                  through one descriptor, remembered per state
     src/state.ts:56-81           saveState: storeBlock (57-58), the skip when
                                  the text and the file's stamp both match the
                                  remembered ones (61-62), writeFileSync to
                                  <file>.<pid>.tmp (66), replaceFileSync with no
                                  stillCurrent (67), a catch that removes the
                                  temp (68-76), then the new stamp (77-79)
     src/intake.ts:287-298        writeAtomic: writeFile (290), replaceFile with
                                  the caller's stillCurrent (291), the abandon
                                  exit that removes the temp and returns false
                                  (292-293), and an rm of the temp in the catch
     src/intake.ts:358-361        adopt: policyUnchanged before writeAtomic, and
                                  PolicyChanged when either says the file moved
     src/overlay.ts:269-294       overlayWriter: refuse unless the content
                                  editFile is about to replace is what the gate
                                  saw (275-280, OverlayHandEditedError), record
                                  the bytes and save (283-284), set the flag
                                  (285), roll the record back on a failed flag
                                  (286-291)

   Content classes: the destination holds one of the complete versions in
   Versions, or Absent (ENOENT). The model never stores bytes, because every
   comparison the code makes is equality. Torn is the one value no step of this
   spec can produce: a mutation produces it to model an in-place write, which is
   the only way a reader could see a mix. Modes abstracts the permission bits
   stat reports and chmod restores (fsedit.ts:285,289): "private" for the
   formatted file the code is written to preserve, "public" for a file created
   with the default mode, NoMode for a destination stat could not read.

   Variables:
     pc         the run's phase: idle, guard, refused, read, transform,
                store-text, policy-check, nochange, tmpwrite, chmod, hook,
                reread, cleanup, rename, replace-wait, published, delete-hook,
                delete-reread, deleted, failed, conflict, crashed
     attempt    the attempt loop's index: 0 for the first attempt, 1 for the
                retry (fsedit.ts:271)
     retries    transient rename errors this replaceFile call has waited out
                (the loop index i at fsedit.ts:233)
     dest       the destination's content
     dMode      the destination's mode
     tmp        the temp file's content, Absent when there is no temp file
     tMode      the temp file's mode
     read       the content this attempt read (fsedit.ts:272), or the policy
                text the sync read before it called adopt
     wanted     what the transform produced: a version, Absent for the null
                transform that deletes, or Undefined for an undefined result
                that keeps the file (fsedit.ts:274); for the document writers,
                the text to publish
     mode       the destination's mode as captured before the temp write, or
                NoMode when stat failed (fsedit.ts:285)
     confirmed  whether the last check found the content this attempt read
                (fsedit.ts:291, 240; intake.ts:361)
     verdict    the guard's answer: tracked, untracked, unknown, or GuardNotRun
                before the guard has run (the policy writer never runs it)
     flag       the path's skip-worktree flag, which outlives the run
     overlaid   this attempt ran the overlay step (fsedit.ts:295)
     gateSaw    the content the overlay gate saw before it called editFile
     saved      the text saveState's process remembers for the store
                (state.ts:51,78)
     stampOk    the store's file stamp still equals the remembered one
     wrote      ghost: this run has replaced or removed the destination
     same       ghost: the transform asked for the content the file already
                holds, or for nothing at all (fsedit.ts:275), or saveState
                skipped an unchanged text
     failedAt   ghost: the site that threw, for the failure witnesses
     lost       ghost: some run published although its last check had found the
                destination changed; monotone for the whole execution
     handLost   ghost: an overlay replaced content the gate never saw
     skipStale  ghost: saveState skipped while the file held another text
     failHistory ghost: an earlier run ended at failed
     advAt      ghost: the window the concurrent writer last wrote in
     advWrites  how many concurrent writes remain
     crashes    how many crashes remain

   Assumptions:
   - One writer, holding the lock. editFile, saveState and adopt are all
     called under it, so no step of one run interleaves with another run's. The
     lock is not a variable here; a second writer would be a second run, which
     is what Return models.
   - The destination's content is one atom, and the concurrent writer replaces
     it with a complete version. A user editing config.toml in an editor, a
     script rewriting it, or a later enplace run with its own pid writes a
     whole file, not a prefix.
   - GuardVerdict is the answer the guard gets for the whole instance: whether
     the checkout tracks the path is a property of the repository, and the
     model does not let it change inside a run. The git index changing between
     the guard check (fsedit.ts:266) and the publish (296) is an assumption,
     not a promise: the code re-checks nothing, so a path that becomes tracked
     in that window is written.
   - RenameRetries is how many transient rename errors one replaceFile call
     waits out. It is 0 on macOS and Linux, where retryableReplace
     (fsedit.ts:224-225) is always false and the rename either lands or
     throws. The shipped Windows value is 8 (REPLACE_DELAYS_MS, 205); the
     matrix uses 1 and 2, because every wait is the same step.
   - Fails selects the sites that may throw: the temp write (288), chmod (289),
     the beforeReplace hook (290, and 278 for the null transform), the re-read
     (291), the overlay's flag (overlay.ts:285) and a rename error that is not
     retried (238). A site in Fails may still succeed on a given attempt, so a
     run can fail once, be called again, and publish; a site not in Fails never
     fails. resolveWritePath, mkdir (283) and stat (285) do not fail: stat's
     failure is modelled as NoMode, which is what the code treats it as.
   - A failure is terminal for the run: editFile throws, saveState throws or
     returns a block, and adopt rolls back, so nothing else in that run writes
     this file. The caller's next call is a new run, with its own guard, its
     own attempt counter and its own temp name.
   - The failure path removes the temp file, and that is the shipped
     behaviour: every step that can throw after the temp exists runs inside the
     try at fsedit.ts:287, whose catch removes the temp before rethrowing
     (300-304); saveState does the same (state.ts:68-76) and so does
     writeAtomic (intake.ts:294-297). The abandon exits remove it too
     (fsedit.ts:297, intake.ts:292). A kill is still exempt: nothing sweeps
     what a dead process left, because the temp name carries that process's
     pid (fsedit.ts:284, state.ts:64) and no code path looks for a temp it did
     not create.
   - The overlay gate saw the destination as it was when the run started
     (gateSaw is set by Start). A taken-over file, whose record carries
     `yours`, is enplace's to write whatever it holds (overlay.ts:274-276); it
     is not modelled, so every overlay here is one that must refuse a hand edit.
   - saveState's process loaded the store when the model starts, so it
     remembers ContentAtStart with a matching stamp; an absent store leaves no
     record (state.ts:51) and never skips. Any concurrent write moves the
     stamp, even one that puts the same text back.
   - Crash is an environment event bounded by CrashBudget and needs
     pc \notin Finished. It is the one way a run stops without finishing, so
     NoStrayTempOnFinish exempts it, and the liveness runs take CrashBudget = 0.
   - AdvWrites bounds the concurrent writer's writes per instance, so the model
     is finite; a writer that never stops is covered by AdvWrites >= 2, because
     the run spends at most two attempts and then reports a conflict.
   - Fairness: weak fairness on every writer step. AdvWrite and Crash get none.

   Not modelled:
   - A concurrent write between a run's last check and its rename: AdvWrite is
     disabled while pc = "rename", and for the policy writer also while it
     writes its temp, because adopt checks the policy (intake.ts:361) before
     writeAtomic creates the temp (290). rename(2) has no compare-and-swap, so
     a write that lands there is still lost. That is the protocol's residual
     gap, and this model states it rather than claiming it away. A write during
     a retry's pause is modelled: it is the window stillCurrent closes.
   - saveState reads the new stamp (state.ts:77) after the rename (67), as a
     second syscall. The model takes the two as one step, so a foreign write to
     the store between them, which saveState would then remember as its own, is
     outside it.
   - The other callers of replaceFile and replaceFileSync (src/sync.ts,
     src/commands/change.ts, src/memory/copy.ts, copyVerified in
     src/intake.ts), which pass their own stillCurrent or none.
   - On Windows an abandoned replace leaves the overlay's flag and record set
     over the hand edit that caused it; the next gate reports that edit.
   - A failure of the first read (fsedit.ts:272) other than ENOENT. It throws
     before a temp file exists, which is the same terminal as a refused guard
     with nothing written, so it adds no state.
   - resolveWritePath, mkdir and the temp name's pid: paths, symlink
     resolution, directory creation and a second process's pid are not state
     here. A temp on a different filesystem (rename would be a copy) and a
     read-only directory are outside the model.
   - Encodings (opts.encoding, the UTF-16LE BOM for task XML) and the file's
     bytes: content is an atom from Versions and every comparison is equality.
   - A missing binary, a 10s timeout, exit 128 with "not a git repository", a
     permission error and a pathspec on another root all collapse into the
     untracked and unknown verdicts (fsedit.ts:56-62, 98, 101, 111, 114).
   - Durability: no disk cache, no fsync, no crash recovery of the directory
     entry, so a crash never leaves a torn destination and the temp file a crash
     leaves behind is the only crash residue the model can see.
   - The overlay's record: putOverlay, its save and its rollback
     (overlay.ts:283-291) are one step with the flag, and a blocked save is the
     same failure as a failed flag.
   - saveState's document: one version of the store's content stands for the
     whole JSON. loadState's merge of a partial document is not modelled, and
     neither are moveDir (intake.ts:267-285) and copyVerified (242-265), which
     are a different protocol.
*)
EXTENDS Naturals

\* Versions: the complete contents the caller or the store may hold
\* ContentAtStart: the destination's content before the first run
\* ModeAtStart: the destination's mode before the first run
\* Shape: "edit" for editFile, "store" for saveState, "policy" for adopt's
\* policy write through writeAtomic
\* GuardVerdict: the answer the guard gets: tracked, untracked or unknown
\* AdvWrites: how many times the concurrent writer may rewrite the destination
\* Fails: the failure sites that may throw
\* CrashBudget: how many times a process may be killed
\* Overlay: the caller passed EditOptions.overlay, which lets a tracked path
\* through and sets its skip-worktree flag before the rename
\* RenameRetries: transient rename errors one replace waits out; 0 off Windows
CONSTANTS Versions, ContentAtStart, ModeAtStart, Shape, GuardVerdict, AdvWrites,
          Fails, CrashBudget, Overlay, RenameRetries

Absent == "absent"
Undefined == "undefined"
Torn == "torn"
NoMode == "nomode"
DefaultMode == "public"
PrivateMode == "private"
GuardNotRun == "notrun"
NoSite == "nose"

Modes == {PrivateMode, DefaultMode}
Contents == Versions \cup {Absent}
Results == Contents \cup {Undefined}
Destinations == Contents \cup {Torn}
Verdicts == {"tracked", "untracked", "unknown"}
Sites == {"tmpwrite", "chmod", "hook", "reread", "flag", "handedit", "rename"}
Windows == {"before", "during", "retry", "after"}
Phases == {"idle", "guard", "refused", "read", "transform", "store-text",
           "policy-check", "nochange", "tmpwrite", "chmod", "hook", "reread",
           "cleanup", "rename", "replace-wait", "published", "delete-hook",
           "delete-reread", "deleted", "failed", "conflict", "crashed"}
\* A run that has stopped and reported: published, no change, refused,
\* deleted, a thrown failure or a conflict
\* (fsedit.ts:268-269,275,281,303,305,307; state.ts:58,62; intake.ts:361).
Finished == {"published", "nochange", "refused", "deleted", "failed",
             "conflict"}
\* The window the re-read closes: after the attempt read the destination and
\* before it re-reads it (fsedit.ts:272 to 291), or before adopt's check
\* (intake.ts:361).
ReadWindow == {"transform", "policy-check", "tmpwrite", "chmod", "hook",
               "delete-hook"}

VARIABLES pc, attempt, dest, dMode, tmp, tMode, read, wanted, mode, confirmed,
          verdict, wrote, same, failedAt, lost, failHistory, advAt, advWrites,
          crashes, flag, retries, overlaid, gateSaw, handLost, saved, stampOk,
          skipStale

file == <<dest, dMode, tmp, tMode>>
locals == <<read, wanted, mode, confirmed>>
marks == <<lost, failHistory, advAt>>
adv == <<advWrites, crashes>>
\* the overlay step's state, and the store's remembered text and stamp
over == <<flag, overlaid, gateSaw, handLost>>
store == <<saved, stampOk, skipStale>>
vars == <<pc, attempt, file, locals, verdict, wrote, same, failedAt, marks, adv,
          over, retries, store>>

Init ==
  /\ pc = "idle"
  /\ attempt = 0
  /\ dest = ContentAtStart
  /\ dMode = ModeAtStart
  /\ tmp = Absent
  /\ tMode = DefaultMode
  /\ read = Absent
  /\ wanted = Undefined
  /\ mode = NoMode
  /\ confirmed = FALSE
  /\ verdict = GuardNotRun
  /\ wrote = FALSE
  /\ same = FALSE
  /\ failedAt = NoSite
  /\ lost = FALSE
  /\ failHistory = FALSE
  /\ advAt = "none"
  /\ advWrites = AdvWrites
  /\ crashes = CrashBudget
  /\ flag = FALSE
  /\ retries = 0
  /\ overlaid = FALSE
  /\ gateSaw = ContentAtStart
  /\ handLost = FALSE
  /\ saved = ContentAtStart
  /\ stampOk = TRUE
  /\ skipStale = FALSE

\* ---- guards shared by several steps ---------------------------------------
\* fsedit.ts:275: undefined keeps the file, and so does the content it already
\* has. A null result (Absent) keeps it only when there is no file to delete.
KeepsFile(w) == w = Undefined \/ w = read
\* The phase a cleared guard enters. A replace reads the file first; saveState
\* builds its text and has nothing to read (state.ts:59-60).
AfterGuard == IF Shape = "store" THEN "store-text" ELSE "read"
\* fsedit.ts:271,293,298,307: a mismatched attempt retries while one attempt
\* remains. adopt's policy write has no loop: a changed policy is reported
\* (intake.ts:361).
RetryAgain == attempt = 0 /\ Shape = "edit"
\* fsedit.ts:291: the destination still holds the content this attempt read.
Confirmed == dest = read
\* The same question asked again after a retry's pause (fsedit.ts:240, 286;
\* intake.ts:359).
StillCurrent == dest = read
\* saveState passes no stillCurrent (state.ts:67), so its retry re-checks
\* nothing.
Blind == Shape = "store"
\* state.ts:61-62: the remembered text is this text and the file's stamp has
\* not moved since it was remembered.
Unchanged(w) == saved = w /\ stampOk
\* The window the concurrent write landed in, for the witness AdvAt.
Window ==
  IF pc \in {"idle", "guard", "read", "store-text"} THEN "before"
  ELSE IF pc \in ReadWindow THEN "during"
  ELSE IF pc = "replace-wait" THEN "retry"
  ELSE "after"
\* The windows no check can close (see Not modelled).
Gap == pc = "rename" \/ (Shape = "policy" /\ pc = "tmpwrite")

\* ---- one run --------------------------------------------------------------
\* The caller's call: resolveWritePath (fsedit.ts:265) or state.file
\* (state.ts:57) resolves the path, which the model does not track. adopt's
\* policy write runs no guard: enplace.toml is the tracked file it is meant to
\* write. The overlay gate looked at the destination just before this call.
\* The run's ghosts reset; lost, handLost and skipStale do not, because they
\* are claims about the whole execution.
Start ==
  /\ pc = "idle"
  /\ pc' = IF Shape = "policy" THEN "read" ELSE "guard"
  /\ attempt' = 0
  /\ retries' = 0
  /\ confirmed' = FALSE
  /\ wrote' = FALSE
  /\ same' = FALSE
  /\ failedAt' = NoSite
  /\ overlaid' = FALSE
  /\ gateSaw' = dest
  /\ UNCHANGED <<file, read, wanted, mode, verdict, lost, failHistory, advAt,
                 adv, flag, handLost, store>>

\* statusOf (fsedit.ts:266) or storeBlock (state.ts:57). A tracked or unknown
\* verdict refuses the write before any attempt runs: the throw at
\* fsedit.ts:268-269, assertWritableStore at 164-168, or the block saveState
\* returns at state.ts:58.
\* With an overlay, editFile lets a tracked edit through (fsedit.ts:267).
Passes(v) == v = "untracked" \/ (v = "tracked" /\ Overlay /\ Shape = "edit")

CheckGuard ==
  /\ pc = "guard"
  /\ verdict' = GuardVerdict
  /\ pc' = IF Passes(GuardVerdict) THEN AfterGuard ELSE "refused"
  /\ UNCHANGED <<file, locals, attempt, wrote, same, failedAt, marks, adv, over,
                 retries, store>>

\* readRawOrNull (fsedit.ts:272), or the sync's read of enplace.toml before it
\* called adopt. The attempt's snapshot is the destination's content.
Read ==
  /\ pc = "read"
  /\ read' = dest
  /\ pc' = "transform"
  /\ UNCHANGED <<file, wanted, mode, confirmed, verdict, attempt, wrote, same,
                 failedAt, marks, adv, over, retries, store>>

\* The caller's transform (fsedit.ts:274-275), which the environment supplies:
\* undefined keeps the file, so does the content it already holds, null deletes
\* it, and anything else replaces it.
Transform ==
  /\ pc = "transform"
  /\ Shape = "edit"
  /\ \E w \in Results :
       /\ wanted' = w
       /\ same' = KeepsFile(w)
       /\ pc' = IF KeepsFile(w) THEN "nochange"
                ELSE IF w = Absent THEN "delete-hook"
                ELSE "tmpwrite"
  /\ UNCHANGED <<file, read, mode, confirmed, verdict, attempt, wrote, failedAt,
                 marks, adv, over, retries, store>>

\* adopt builds the policy text with the new entry (intake.ts:324), which
\* always differs from the text it was given.
PolicyText ==
  /\ pc = "transform"
  /\ Shape = "policy"
  /\ wanted' \in Versions \ {read}
  /\ pc' = "policy-check"
  /\ UNCHANGED <<file, read, mode, confirmed, verdict, attempt, wrote, same,
                 failedAt, marks, adv, over, retries, store>>

\* intake.ts:359-361: policyUnchanged before writeAtomic. A policy that moved
\* since the sync read it is PolicyChanged, with no temp file made.
PolicyCheck ==
  /\ pc = "policy-check"
  /\ confirmed' = Confirmed
  /\ pc' = IF Confirmed THEN "tmpwrite" ELSE "conflict"
  /\ UNCHANGED <<file, read, wanted, mode, verdict, attempt, wrote, same,
                 failedAt, marks, adv, over, retries, store>>

\* state.ts:59-62: saveState serializes the state and returns without writing
\* when the remembered text and stamp both match. skipStale records a skip
\* taken while the file held something else; only a mutation reaches it.
StoreText ==
  /\ pc = "store-text"
  /\ \E w \in Versions :
       /\ wanted' = w
       /\ same' = Unchanged(w)
       /\ skipStale' = (skipStale \/ (Unchanged(w) /\ dest # w))
       /\ pc' = IF Unchanged(w) THEN "nochange" ELSE "tmpwrite"
  /\ UNCHANGED <<file, read, mode, confirmed, verdict, attempt, wrote, failedAt,
                 marks, adv, over, retries, saved, stampOk>>

\* The replacement goes to a sibling temp file, never to the destination
\* (fsedit.ts:283-288). mode captures the destination's mode before the temp
\* exists (285), which is why a failed stat leaves NoMode and the chmod is
\* skipped. The failure branch is the shipped catch's cleanup of the temp file
\* (300-304).
TmpWrite ==
  /\ pc = "tmpwrite"
  /\ Shape = "edit"
  /\ mode' = IF dest = Absent THEN NoMode ELSE dMode
  /\ tMode' = DefaultMode
  /\ \/ /\ pc' = "chmod"
        /\ tmp' = wanted
        /\ failedAt' = failedAt
     \/ /\ "tmpwrite" \in Fails
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ failedAt' = "tmpwrite"
  /\ UNCHANGED <<dest, dMode, read, wanted, confirmed, verdict, attempt, wrote,
                 same, marks, adv, over, retries, store>>

\* saveState (state.ts:64-66) and writeAtomic (intake.ts:288-290) publish a
\* document built in memory, with no chmod, hook or re-read. saveState never
\* reads the destination, so confirmed is true by construction: a concurrent
\* write to a device store is clobbered by design. The policy writer keeps the
\* answer adopt's check gave. Both remove their temp in the catch
\* (state.ts:68-76, intake.ts:294-297).
DocConfirmed == Blind \/ confirmed
DocTmpWrite ==
  /\ pc = "tmpwrite"
  /\ Shape # "edit"
  /\ tMode' = DefaultMode
  /\ confirmed' = DocConfirmed
  /\ \/ /\ pc' = "rename"
        /\ tmp' = wanted
        /\ failedAt' = failedAt
     \/ /\ "tmpwrite" \in Fails
        /\ pc' = "failed"
        /\ failedAt' = "tmpwrite"
        /\ tmp' = Absent
  /\ UNCHANGED <<dest, dMode, read, wanted, mode, attempt, verdict, wrote, same,
                 marks, adv, over, retries, store>>

\* chmod(tmp, mode & 0o7777) (fsedit.ts:289) keeps the destination's mode
\* on the replacement. NoMode means stat failed and the call is skipped.
Chmod ==
  /\ pc = "chmod"
  /\ \/ /\ pc' = "hook"
        /\ tMode' = IF mode = NoMode THEN tMode ELSE mode
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ "chmod" \in Fails
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ tMode' = tMode
        /\ failedAt' = "chmod"
  /\ UNCHANGED <<dest, dMode, read, wanted, mode, confirmed, verdict, attempt,
                 wrote, same, marks, adv, over, retries, store>>

\* beforeReplace (fsedit.ts:290), a caller hook that may throw after the temp
\* file exists and before the destination is re-read.
Hook ==
  /\ pc = "hook"
  /\ \/ /\ pc' = "reread"
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ "hook" \in Fails
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ failedAt' = "hook"
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, confirmed, verdict,
                 attempt, wrote, same, marks, adv, over, retries, store>>

\* The re-read (fsedit.ts:291-294). confirmed records whether the destination
\* still holds the content this attempt read; a mismatch abandons the attempt
\* instead of publishing, which is what NoLostUpdate buys.
Reread ==
  /\ pc = "reread"
  /\ \/ /\ confirmed' = Confirmed
        /\ pc' = IF Confirmed THEN "rename" ELSE "cleanup"
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ "reread" \in Fails
        /\ confirmed' = Confirmed
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ failedAt' = "reread"
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, verdict, attempt, wrote,
                 same, marks, adv, over, retries, store>>

\* The overlay step (fsedit.ts:295, overlay.ts:269-294), once per attempt and
\* before the replace. It refuses when the content the attempt read, which the
\* re-read has just confirmed, is not what the gate saw: that is a hand edit
\* made since the gate, and OverlayHandEditedError leaves it in place
\* (overlay.ts:275-280). Otherwise it records the bytes and runs
\* git update-index --skip-worktree (283-285). A held index.lock fails that,
\* the record is rolled back (286-291), and editFile removes the temp file and
\* writes nothing.
Mine == read = gateSaw
SetFlag ==
  /\ pc = "rename"
  /\ verdict = "tracked"
  /\ ~overlaid
  /\ \/ /\ Mine
        /\ pc' = "rename"
        /\ flag' = TRUE
        /\ overlaid' = TRUE
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ ~Mine
        /\ pc' = "failed"
        /\ flag' = flag
        /\ overlaid' = overlaid
        /\ tmp' = Absent
        /\ failedAt' = "handedit"
     \/ /\ Mine
        /\ "flag" \in Fails
        /\ pc' = "failed"
        /\ flag' = flag
        /\ overlaid' = overlaid
        /\ tmp' = Absent
        /\ failedAt' = "flag"
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, confirmed, verdict,
                 attempt, wrote, same, marks, adv, gateSaw, handLost, retries,
                 store>>

\* An abandoned attempt drops its temp file: after a mismatched re-read
\* (fsedit.ts:292-293), after a retried replace found the destination changed
\* (297-298), and in writeAtomic (intake.ts:292-293). editFile's loop reads
\* again while an attempt remains and the second mismatch is EditConflictError
\* (307); adopt reports PolicyChanged. The next attempt is a new replaceFile
\* call and a new overlay step.
Cleanup ==
  /\ pc = "cleanup"
  /\ attempt' = IF RetryAgain THEN 1 ELSE attempt
  /\ pc' = IF RetryAgain THEN "read" ELSE "conflict"
  /\ tmp' = Absent
  /\ retries' = 0
  /\ overlaid' = FALSE
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, confirmed, verdict,
                 wrote, same, failedAt, marks, adv, flag, gateSaw, handLost,
                 store>>

\* The replace (fsedit.ts:228-260). rename(tmp, path) makes the destination
\* the temp file's content and mode in one step, which is what keeps it
\* atomic. lost records a publish that the last check did not confirm; only a
\* mutation reaches it. A tracked destination is renamed over only once this
\* attempt's overlay step has run. saveState remembers the text and the new
\* stamp (state.ts:77-79).
\* An error that is not retried throws (238) and the shipped catch removes the
\* temp file. On Windows a transient error with a delay left goes to the pause
\* instead, and one after the last delay throws like any other.
FlagReady == verdict # "tracked" \/ overlaid

Rename ==
  /\ pc = "rename"
  /\ FlagReady
  /\ \/ /\ pc' = "published"
        /\ dest' = tmp
        /\ dMode' = tMode
        /\ tmp' = Absent
        /\ wrote' = TRUE
        /\ lost' = (lost \/ ~confirmed)
        /\ handLost' = (handLost \/ (verdict = "tracked" /\ read # gateSaw))
        /\ saved' = IF Shape = "store" THEN tmp ELSE saved
        /\ stampOk' = (Shape = "store" \/ stampOk)
        /\ failedAt' = failedAt
        /\ retries' = retries
     \/ /\ "rename" \in Fails \/ (RenameRetries > 0 /\ retries = RenameRetries)
        /\ pc' = "failed"
        /\ dest' = dest
        /\ dMode' = dMode
        /\ tmp' = Absent
        /\ wrote' = wrote
        /\ lost' = lost
        /\ handLost' = handLost
        /\ saved' = saved
        /\ stampOk' = stampOk
        /\ failedAt' = "rename"
        /\ retries' = retries
     \/ /\ retries < RenameRetries
        /\ pc' = "replace-wait"
        /\ retries' = retries + 1
        /\ UNCHANGED <<dest, dMode, tmp, wrote, lost, handLost, saved, stampOk,
                       failedAt>>
  /\ UNCHANGED <<tMode, read, wanted, mode, confirmed, verdict, attempt, same,
                 failHistory, advAt, adv, flag, overlaid, gateSaw, skipStale>>

\* After the pause (fsedit.ts:239-240, 256-257): stillCurrent is the same
\* re-read for editFile (286) and policyUnchanged for adopt (intake.ts:359). A
\* destination that moved during the pause ends the replace with false, and
\* the caller drops the temp. saveState passes no stillCurrent, so its loop
\* goes straight back to the rename.
Recheck ==
  /\ pc = "replace-wait"
  /\ confirmed' = (Blind \/ StillCurrent)
  /\ pc' = IF Blind \/ StillCurrent THEN "rename" ELSE "cleanup"
  /\ UNCHANGED <<file, read, wanted, mode, verdict, attempt, wrote, same,
                 failedAt, marks, adv, over, retries, store>>

\* fsedit.ts:277-278: the null transform. A tracked path throws
\* TrackedPathError, because an overlay never deletes; otherwise the hook runs
\* before the destination is re-read. No temp file exists on this branch, so a
\* throw leaves none.
DeleteHook ==
  /\ pc = "delete-hook"
  /\ \/ /\ pc' = IF verdict = "tracked" THEN "failed" ELSE "delete-reread"
        /\ failedAt' = failedAt
     \/ /\ "hook" \in Fails
        /\ pc' = "failed"
        /\ failedAt' = "hook"
  /\ UNCHANGED <<file, locals, verdict, attempt, wrote, same, marks, adv, over,
                 retries, store>>

\* fsedit.ts:279-280: the re-read and the rm. Deleting publishes no content, so
\* a mismatch only costs a retry; the rm is the run's only change to the
\* destination on this branch. The re-read and the rm are one step here, so the
\* window between them is the same one the model does not cover.
DeleteReread ==
  /\ pc = "delete-reread"
  /\ \/ /\ Confirmed
        /\ dest' = Absent
        /\ wrote' = TRUE
        /\ attempt' = attempt
        /\ pc' = "deleted"
        /\ failedAt' = failedAt
     \/ /\ ~Confirmed
        /\ dest' = dest
        /\ wrote' = wrote
        /\ attempt' = IF RetryAgain THEN 1 ELSE attempt
        /\ pc' = IF RetryAgain THEN "read" ELSE "conflict"
        /\ failedAt' = failedAt
     \/ /\ "reread" \in Fails
        /\ dest' = dest
        /\ wrote' = wrote
        /\ attempt' = attempt
        /\ pc' = "failed"
        /\ failedAt' = "reread"
  /\ UNCHANGED <<dMode, tmp, tMode, read, wanted, mode, confirmed, verdict, same,
                 marks, adv, over, retries, store>>

\* editFile returns (fsedit.ts:275,281,305,307), saveState returns
\* (state.ts:58,62,80) or adopt goes on (intake.ts:361); the caller may call
\* again. failHistory is what the witness
\* RecoveredAfterFailure reads.
Return ==
  /\ pc \in Finished
  /\ pc' = "idle"
  /\ failHistory' = (failHistory \/ pc = "failed")
  /\ UNCHANGED <<file, locals, verdict, attempt, wrote, same, failedAt, lost,
                 advAt, adv, over, retries, store>>

\* ---- between the writer's steps -------------------------------------------
\* The concurrent external writer: the user in an editor, another process, or a
\* later enplace run with its own pid. It writes a complete version, never a
\* mix, and it may write between any two writer steps except between a run's
\* last check and its rename (see Not modelled). It does not touch the snapshot
\* the writer read, so Confirmed falls when it lands inside the read window and
\* StillCurrent when it lands in a retry's pause. Any write moves the store's
\* stamp.
AdvWrite ==
  /\ advWrites > 0
  /\ ~Gap
  /\ advWrites' = advWrites - 1
  /\ dest' \in Contents \ {dest}
  /\ advAt' = Window
  /\ stampOk' = FALSE
  /\ UNCHANGED <<pc, attempt, dMode, tmp, tMode, read, wanted, mode, confirmed,
                 verdict, wrote, same, failedAt, lost, failHistory, crashes, over,
                 retries, saved, skipStale>>

\* A killed process. Whatever temp file it had stays on disk under this run's
\* pid, for nobody to remove, which is why NoStrayTempOnFinish exempts it and
\* why the liveness runs take CrashBudget = 0.
Crash ==
  /\ crashes > 0
  /\ pc \notin Finished
  /\ pc # "crashed"
  /\ crashes' = crashes - 1
  /\ pc' = "crashed"
  /\ UNCHANGED <<attempt, file, locals, verdict, wrote, same, failedAt, lost,
                 failHistory, advAt, advWrites, over, retries, store>>

\* The process is gone, so nothing in the run advances again and whatever the
\* run left on disk, including a temp file, stays there. This is the state
\* NoStrayTempOnFinish exempts.
Crashed ==
  /\ pc = "crashed"
  /\ UNCHANGED vars

Next == Start \/ CheckGuard \/ Read \/ Transform \/ PolicyText \/ PolicyCheck \/
        StoreText \/ TmpWrite \/ DocTmpWrite \/ Chmod \/ Hook \/ Reread \/
        SetFlag \/ Cleanup \/ Rename \/ Recheck \/ DeleteHook \/ DeleteReread \/
        Return \/ AdvWrite \/ Crash \/ Crashed

\* Weak fairness on every writer step. The concurrent writer and the crash get
\* none: the environment may rewrite the file or kill the process at any point.
Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(CheckGuard) /\
        WF_vars(Read) /\ WF_vars(Transform) /\ WF_vars(PolicyText) /\
        WF_vars(PolicyCheck) /\ WF_vars(StoreText) /\ WF_vars(TmpWrite) /\
        WF_vars(DocTmpWrite) /\ WF_vars(Chmod) /\ WF_vars(Hook) /\
        WF_vars(Reread) /\ WF_vars(SetFlag) /\ WF_vars(Cleanup) /\ WF_vars(Rename) /\
        WF_vars(Recheck) /\ WF_vars(DeleteHook) /\ WF_vars(DeleteReread) /\
        WF_vars(Return)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Phases
  /\ attempt \in 0..1
  /\ dest \in Destinations
  /\ dMode \in Modes
  /\ tmp \in Contents
  /\ tMode \in Modes
  /\ read \in Contents
  /\ wanted \in Results
  /\ mode \in Modes \cup {NoMode}
  /\ confirmed \in BOOLEAN
  /\ verdict \in Verdicts \cup {GuardNotRun}
  /\ wrote \in BOOLEAN
  /\ same \in BOOLEAN
  /\ failedAt \in Sites \cup {NoSite}
  /\ lost \in BOOLEAN
  /\ failHistory \in BOOLEAN
  /\ advAt \in Windows \cup {"none"}
  /\ advWrites \in 0..AdvWrites
  /\ crashes \in 0..CrashBudget
  /\ flag \in BOOLEAN
  /\ retries \in 0..RenameRetries
  /\ overlaid \in BOOLEAN
  /\ gateSaw \in Contents
  /\ handLost \in BOOLEAN
  /\ saved \in Contents
  /\ stampOk \in BOOLEAN
  /\ skipStale \in BOOLEAN

\* 1. AtomicContent: the destination always holds one of the complete versions
\* or is absent. A reader never sees a mix, because the replacement is written
\* to the temp file and the destination is replaced by rename
\* (fsedit.ts:283-296, state.ts:64-67, intake.ts:288-291).
AtomicContent == dest \in Contents

\* 2. NoLostUpdate: no publish followed a check that had found the destination
\* changed. The re-read (fsedit.ts:291-294) compares what it finds with the
\* content this attempt read, and a mismatch drops the temp and retries instead
\* of publishing. A retried rename asks again after its pause (240) and gives
\* up the same way (296-299), and so does adopt's policy write (intake.ts:361,
\* 291-293). lost is only ever set by Rename. saveState re-reads nothing (see
\* DocTmpWrite), so the claim does not cover the device store.
NoLostUpdate == lost = FALSE

\* 3. TrackedNeverWritten: a tracked verdict never results in the writer
\* changing the destination. fsedit.ts:268 throws TrackedPathError before any
\* attempt, assertWritableStore (166) throws for a credential store, and
\* storeBlock (159) hands saveState a block it returns instead of writing.
TrackedNeverWritten == (verdict = "tracked" /\ ~Overlay) => wrote = FALSE

\* 8. OverlayOnlyFlagged: with an overlay, a tracked path is replaced only
\* after its skip-worktree flag is set. The delete path never sets the flag, so a
\* delete of a tracked file breaks it too; a later delete by the outside writer is
\* not enplace's write.
OverlayOnlyFlagged == (verdict = "tracked" /\ wrote) => flag

\* 9. HandEditKept: an overlay never replaces content the gate did not see.
\* overlayWriter throws OverlayHandEditedError for it (overlay.ts:275-280) and
\* the user's version stays in place.
HandEditKept == handLost = FALSE

\* 4. UnknownNeverWritten: an unknown verdict never results in a write either.
\* classify (fsedit.ts:56-62) answers unknown for a missing git, a timeout, a
\* failed command or any other exit, and the guard fails closed: 269
\* TrackedCheckError, 167 assertWritableStore, and storeBlock's
\* tracked-or-unknown branch (156-161).
UnknownNeverWritten == verdict = "unknown" => wrote = FALSE

\* 5. NoStrayTempOnFinish: a run that publishes, returns "no change", is
\* refused, deletes, reports a failure or reports a conflict has no temp file
\* left. The temp names are <path>.enplace-<pid> (fsedit.ts:284) and
\* <file>.<pid>.tmp (state.ts:64, intake.ts:288). Every shipped failure path
\* removes its temp: fsedit.ts:300-304 covers a throw from writeFile, chmod,
\* the hook, the re-read, the overlay or the replace, state.ts:68-76 covers a
\* failed writeFileSync or replaceFileSync, and intake.ts:294-297 covers
\* writeAtomic. The abandon exits remove it too (fsedit.ts:292, 297;
\* intake.ts:292). A crash is exempt: the process is gone and nothing in the
\* run can remove what it left, because the temp name carries that process's
\* pid.
NoStrayTempOnFinish == pc \in Finished => tmp = Absent

\* 6. NoWriteWithoutChange: when the transform yields undefined, or the content
\* the file already holds, the file is not replaced at all (fsedit.ts:274-275),
\* and a saveState that skips writes nothing (state.ts:61-62). same is only ever
\* set by Transform and StoreText.
NoWriteWithoutChange == same = FALSE \/ wrote = FALSE

\* 10. SkipOnlyWhenCurrent: saveState skips only when the store file holds the
\* text it would have written. The stamp comparison at state.ts:62 is what
\* tells a file somebody else rewrote from the one this process last saved.
SkipOnlyWhenCurrent == skipStale = FALSE

\* 7. BoundedRetry: a run that is under way either finishes or reports a
\* conflict, so it never loops. The attempt loop is bounded by attempt < 2
\* (fsedit.ts:271) and the last mismatch throws EditConflictError (307); the
\* replace's loop is bounded by its delays and throws after the last one (238).
BoundedRetry == (pc \notin {"idle", "crashed"}) ~> (pc \in Finished)

\* Reach predicates: one per state a property above depends on.
\* the re-read found the destination changed, so the attempt dropped its temp
RereadMismatch == pc = "cleanup" /\ retries = 0
\* the guard answered tracked / unknown and the run was refused
TrackedSeen == verdict = "tracked"
UnknownSeen == verdict = "unknown"
\* the temp write threw and the run reports a failure (fsedit.ts:288)
TempWriteFailed == pc = "failed" /\ failedAt = "tmpwrite"
\* a completed publish kept the destination's mode (fsedit.ts:285,289,296)
KeptMode == pc = "published" /\ dMode = PrivateMode
\* the concurrent write landed in each of the windows
AdvBeforeRead == advAt = "before"
AdvDuringRead == advAt = "during"
AdvAfterPublish == pc = "published" /\ advAt = "after"
AdvDuringRetry == advAt = "retry"
\* the transform asked for the removal and the rm ran (fsedit.ts:276-281)
Deleted == pc = "deleted"
\* a later run published after an earlier run failed
RecoveredAfterFailure == pc = "published" /\ failHistory
\* an overlay replaced a tracked file, an overlay whose flag failed, and an
\* overlay that refused a hand edit
OverlayPublished == pc = "published" /\ verdict = "tracked"
FlagFailed == pc = "failed" /\ failedAt = "flag"
HandEditRefused == pc = "failed" /\ failedAt = "handedit"
\* the destination was absent, so stat gave no mode and chmod was skipped
\* (fsedit.ts:285,289)
NoModeToKeep == pc = "chmod" /\ mode = NoMode
\* a rename that failed transiently landed on a later try
RetriedThenPublished == pc = "published" /\ retries > 0
\* a retried replace found the destination changed and gave the attempt up
RetryAbandoned == pc = "cleanup" /\ retries > 0
\* the rename still failed after the last delay
RetriesExhausted == pc = "failed" /\ failedAt = "rename" /\ retries = RenameRetries /\ RenameRetries > 0
\* saveState skipped an unchanged text, and wrote one a concurrent write had
\* made stale
StoreSkipped == Shape = "store" /\ pc = "nochange"
StoreRewroteAfterForeignWrite == Shape = "store" /\ pc = "published" /\ advAt = "before" /\ dest = saved
\* adopt found the policy changed before it wrote, and during a retry's pause
PolicyChangedBeforeWrite == Shape = "policy" /\ pc = "conflict" /\ advAt = "during"
PolicyAbandoned == Shape = "policy" /\ pc = "conflict" /\ advAt = "retry"
====
