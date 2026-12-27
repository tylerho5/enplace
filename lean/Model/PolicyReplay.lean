/-
Sequential algebra of enplace's semantic commit replay.

When a device's own commits cannot be rebased onto the remote, `pull` decomposes each local
commit's policy file into `ReplayOp`s, one per entry the commit changed, and applies them to the
remote file. Every op carries the entry's value before the commit (`was`) and after it. An entry
only the local commit changed takes the local value. An entry both sides changed the same way is
left alone. An entry both sides changed differently refuses the whole replay, so the device stays
parked and neither file is overwritten.

Sources this model follows:
- src/repo.ts
  - 277-286 `type ReplayOp`: `reach`, `repo_copy`, `group`, `mcp`, `skill`, `export`, `source`,
    `source_fields`, `follow`.
  - 288-290 `canon`: the equality every guard uses. The model writes it as `=`.
  - 292-351 `opsBetween`: one op per entry whose value differs between the commit's parent and the
    commit (`opOf`). 311-326 a source both sides of the commit hold replays per field, and a pin
    change replays either as a recorded follow move or as a deliberate `pin` and `follow` pair
    (`deliberate`, `emitsFollow`). 342-349 an export replays per key, a removed key as null
    (`exportOps`).
  - 353-435 `applyOp`. 364-381 `reach`, `repo_copy` and `group` (`applyKeyed`). 382-393 `mcp` and
    `skill`, where a removed definition only checks and the reach op that follows deletes the
    entry (`applyDef`). 394-404 `export` (`applyExport`). 405-413 `source`, which leaves the pin
    out of the comparison when the remote follows (`applySource`). 414-425 `source_fields`, which
    guards every field but `pin` and `follow` (`applyFields`). 428-433 `follow` (`applyFollow`).
  - 480-524 `planReplay`: each commit's ops read the remote policy as it stood before that commit
    (`start`, line 513) and write into the running text (`applyOps`, `replay`); any refusal returns
    null, and line 215 then builds nothing, so the branch stays where it was (`landed`).
- src/policy/edit.ts
  - 242 `setReach`, 282 `setRepoCopy`, 307 `setGroup`, 319 `defineItem`, 441 `writeSource`,
    468 `setExport`: each writes one entry and leaves every other entry's value as it was. The
    model takes that as given (`setKey`).

Assumptions:
- A policy table is a map from a key to an optional value (`Store`); `none` is an absent entry, and
  for an export key it is the `null` of lines 344-348. Values are compared with `=`, standing for
  `canon` and `sameReach`. `sameReach` compares the written form (`src/policy/reach.ts:315`), so two
  reaches that mean the same and are written differently are different values here, as in the code.
- One commit holds at most one op per key of one table, which is what `opsBetween` emits.
- The tables are independent. The two places the code couples them are outside the model: a
  removed source drops its own reach op (`wholeSource`, lines 310-317 and 336), and a removed
  definition relies on the reach op that follows it (lines 293-294).
- A source is its `pin`, its `follow` flag and the rest of its fields taken as one value (`Src`).

Known gaps in the code, recorded and not proved away. Both were reproduced against `12174cf`
through `pull` with two clones:
- R1. `opsBetween` compares `mcp`, `skills`, `sources`, `groups`, `reach`, `repoCopy` and `exports`.
  It never compares `policy.agents`, `policy.hook`, `dashboard` or `min_version`, so a commit that
  edits only those yields no op. `enplace ignore mcp:x --agent a` writes `[agents.a.mcp] ignore`
  (`src/commands/ignore.ts:31-32`). When that commit is replayed, the result is the remote text and
  the ignore line is gone, with nothing reported. In the model this is
  `remote_untouched_key_survives` read the other way: a key with no op keeps the remote's value.
- R2. Lines 420-421 exempt `pin` and `follow` from the `was` guard, so a pin the local commit set on
  purpose replaces a different pin the remote set on purpose, and nothing is reported. Every other
  field refuses. `exempt_field_overwrites_remote_change` states what the code does; it is not a
  claim that this is wanted.

Outside the model: TOML text and comments, parse errors (`planReplay` refuses on them, lines
505-519), `libraryAt` and `repoSkillsAt`, the non-policy files a commit carries, the rebase that
runs first, and git mechanics, which `tla/ReplayTransaction.tla` covers.
-/

namespace PolicyReplay

variable {K V P R : Type} [DecidableEq K] [DecidableEq V] [DecidableEq P] [DecidableEq R]

/-! ## One entry -/

/-- A `ReplayOp` for one entry: its value before the local commit and after it; `none` is an
absent entry (`src/repo.ts:277-286`). -/
structure Op (V : Type) where
  was : Option V
  now : Option V
deriving DecidableEq, Repr

/-- `opsBetween` for one key (`src/repo.ts:295-341`): an op only where the commit changed the entry. -/
def opOf (before after : Option V) : Option (Op V) :=
  if before = after then none else some ⟨before, after⟩

/-- What `applyOp` does with one entry: return the text as it is, write a value, or throw. -/
inductive Step (V : Type) where
  | keep
  | write (v : Option V)
  | refuse
deriving DecidableEq, Repr

/-- The guard every case of `applyOp` shares (`src/repo.ts:364-381`): the remote already holds the
local value, the remote changed the entry too, or the local value lands. `exempt` is the
`key !== "pin" && key !== "follow"` test of line 421, which skips the second check. -/
def applyField (exempt : Bool) (start : Option V) (op : Op V) : Step V :=
  if start = op.now then .keep
  else if !exempt && decide (start ≠ op.was) then .refuse
  else .write op.now

/-- The `reach`, `repo_copy` and `group` cases (`src/repo.ts:364-381`). -/
def applyKeyed (start : Option V) (op : Op V) : Step V := applyField false start op

/-- The entry's value after a step that did not refuse. -/
def Step.after (start : Option V) : Step V → Option V
  | .keep => start
  | .write v => v
  | .refuse => start

/-- An entry only the local commit changed takes the local value. -/
theorem local_change_lands (start : Option V) (op : Op V)
    (h : start = op.was) (hne : op.was ≠ op.now) :
    applyKeyed start op = .write op.now := by
  subst h
  simp [applyKeyed, applyField, hne]

/-- An entry both sides changed the same way is left alone. -/
theorem same_change_is_noop (start : Option V) (op : Op V) (h : start = op.now) :
    applyKeyed start op = .keep := by
  simp [applyKeyed, applyField, h]

/-- An entry both sides changed differently refuses. -/
theorem both_changed_refuses (start : Option V) (op : Op V)
    (h1 : start ≠ op.was) (h2 : start ≠ op.now) :
    applyKeyed start op = .refuse := by
  simp [applyKeyed, applyField, h1, h2]

/-- Replaying an op on its own result changes nothing. -/
theorem replay_idempotent (start : Option V) (op : Op V) (h : applyKeyed start op ≠ .refuse) :
    applyKeyed ((applyKeyed start op).after start) op = .keep := by
  unfold applyKeyed applyField at *
  by_cases h1 : start = op.now
  · simp [h1, Step.after]
  · by_cases h2 : start = op.was
    · subst h2
      simp [h1, Step.after]
    · simp [h1, h2] at h

/-! ## One table -/

/-- One policy table: a key's value, `none` where the table has no such entry. -/
abbrev Store (K V : Type) := K → Option V

/-- The single-entry writers of `src/policy/edit.ts`: one key changes, every other key stays. -/
def setKey (s : Store K V) (k : K) (v : Option V) : Store K V :=
  fun j => if j = k then v else s j

/-- A replay result: the new table, or the `throw` that `planReplay` turns into null. -/
inductive Res (α : Type) where
  | ok (v : α)
  | refused

/-- One commit's ops on one table (`src/repo.ts:513-520`): every op reads `start`, the remote policy
before this commit's ops, and writes into the running text. -/
def applyOps (exempt : K → Bool) (start : Store K V) : List (K × Op V) → Store K V → Res (Store K V)
  | [], text => .ok text
  | (k, op) :: rest, text =>
    match applyField (exempt k) (start k) op with
    | .refuse => .refused
    | .keep => applyOps exempt start rest text
    | .write v => applyOps exempt start rest (setKey text k v)

/-- The commits in order (`src/repo.ts:499-521`): each starts from the text the previous one left. -/
def replay (exempt : K → Bool) : List (List (K × Op V)) → Store K V → Res (Store K V)
  | [], text => .ok text
  | c :: cs, text =>
    match applyOps exempt text c text with
    | .refused => .refused
    | .ok t => replay exempt cs t

/-- What the branch holds afterwards (`src/repo.ts:215-217`): the replayed text, or the remote's own
text when the replay refused and nothing was built. -/
def landed (exempt : K → Bool) (remote : Store K V) (commits : List (List (K × Op V))) : Store K V :=
  match replay exempt commits remote with
  | .ok t => t
  | .refused => remote

/-- A key no op names keeps the value it had: the remote's other entries survive a replay. -/
theorem remote_untouched_key_survives (exempt : K → Bool) (start : Store K V)
    (ops : List (K × Op V)) (text t : Store K V) (k : K)
    (h : applyOps exempt start ops text = .ok t) (hk : ∀ kop ∈ ops, kop.1 ≠ k) :
    t k = text k := by
  induction ops generalizing text with
  | nil =>
    simp only [applyOps, Res.ok.injEq] at h
    rw [← h]
  | cons kop rest ih =>
    obtain ⟨j, op⟩ := kop
    have hj : j ≠ k := hk (j, op) List.mem_cons_self
    have hrest : ∀ kop ∈ rest, kop.1 ≠ k := fun kop hm => hk kop (List.mem_cons_of_mem _ hm)
    simp only [applyOps] at h
    split at h
    · cases h
    · exact ih text h hrest
    · rw [ih _ h hrest]
      simp [setKey, Ne.symm hj]

/-- Ops on different keys land the same way in either order. -/
theorem distinct_keys_commute (exempt : K → Bool) (start : Store K V) (a b : K × Op V)
    (text : Store K V) (hk : a.1 ≠ b.1) :
    applyOps exempt start [a, b] text = applyOps exempt start [b, a] text := by
  obtain ⟨ka, oa⟩ := a
  obtain ⟨kb, ob⟩ := b
  have hk' : ka ≠ kb := hk
  have hset : ∀ va vb : Option V,
      setKey (setKey text ka va) kb vb = setKey (setKey text kb vb) ka va := by
    intro va vb
    funext j
    simp only [setKey]
    by_cases h1 : j = ka <;> by_cases h2 : j = kb <;> simp_all
  simp only [applyOps]
  cases applyField (exempt ka) (start ka) oa <;> cases applyField (exempt kb) (start kb) ob <;>
    simp [hset]

/-- One entry both sides changed differently refuses the whole replay, and the branch keeps the
remote's text: no other op of that commit, and no later commit, lands. -/
theorem refusal_changes_nothing (exempt : K → Bool) (remote : Store K V) (c : List (K × Op V))
    (cs : List (List (K × Op V))) (k : K) (op : Op V)
    (hmem : (k, op) ∈ c) (hex : exempt k = false)
    (h1 : remote k ≠ op.was) (h2 : remote k ≠ op.now) :
    landed exempt remote (c :: cs) = remote := by
  have aux : ∀ text, applyOps exempt remote c text = .refused := by
    induction c with
    | nil => simp at hmem
    | cons kop rest ih =>
      intro text
      obtain ⟨j, o⟩ := kop
      simp only [applyOps]
      rcases List.mem_cons.mp hmem with heq | hin
      · cases heq
        simp [applyField, hex, h1, h2]
      · split <;> simp [ih hin]
  simp [landed, replay, aux]

/-! ## Definitions (`mcp`, `skill`) -/

/-- The `mcp` and `skill` cases (`src/repo.ts:382-393`): the guard of `applyKeyed`, and then
`op.def ? defineItem(...) : text`, so a removed definition is checked and not written. -/
def applyDef (start : Option V) (op : Op V) : Step V :=
  match applyKeyed start op with
  | .write none => .keep
  | s => s

/-- A local definition edit lands on a definition the remote left alone. -/
theorem definition_edit_lands (start : Option V) (op : Op V) (v : V)
    (h : start = op.was) (hn : op.now = some v) (hne : op.was ≠ some v) :
    applyDef start op = .write (some v) := by
  subst h
  simp [applyDef, applyKeyed, applyField, hn, hne]

/-- A local definition removal writes nothing itself; the reach op that follows deletes the entry. -/
theorem definition_removal_is_check_only (start : Option V) (op : Op V)
    (h : start = op.was) (hn : op.now = none) :
    applyDef start op = .keep := by
  subst h
  by_cases h0 : op.was = none <;> simp [applyDef, applyKeyed, applyField, hn, h0]

/-- A definition both sides changed differently refuses, a local removal included. -/
theorem definition_conflict_refuses (start : Option V) (op : Op V)
    (h1 : start ≠ op.was) (h2 : start ≠ op.now) :
    applyDef start op = .refuse := by
  simp [applyDef, applyKeyed, applyField, h1, h2]

/-! ## Exports -/

/-- An unchanged entry has no op. -/
theorem unchanged_entry_has_no_op (v : Option V) : opOf v v = none := by
  simp [opOf]

/-- A changed entry's op carries the value before the commit and the value after it. -/
theorem changed_entry_op_records_both_sides (before after : Option V) (h : before ≠ after) :
    opOf before after = some ⟨before, after⟩ := by
  simp [opOf, h]

/-- The `export` op of one repo (`src/repo.ts:344-349`): the keys whose mode the commit changed, each
with its previous value, a removed key as `none`. -/
def exportOps (keys : List K) (before after : Store K V) : List (K × Op V) :=
  keys.filterMap fun k => (opOf (before k) (after k)).map fun op => (k, op)

/-- The `export` case (`src/repo.ts:394-404`): each key is guarded on its own, and the changed keys
are merged over the remote's export table. -/
def applyExport (current : Store K V) (ops : List (K × Op V)) : Res (Store K V) :=
  applyOps (fun _ => false) current ops current

omit [DecidableEq K] in
/-- A key the local commit removed replays as a null guarded by its previous value. -/
theorem export_removed_key_replays_as_null (keys : List K) (before after : Store K V) (k : K) (m : V)
    (hk : k ∈ keys) (hb : before k = some m) (ha : after k = none) :
    (k, (⟨some m, none⟩ : Op V)) ∈ exportOps keys before after := by
  simp only [exportOps, List.mem_filterMap]
  exact ⟨k, hk, by simp [opOf, hb, ha]⟩

/-- A null lands as a removal where the remote still holds the previous value. -/
theorem export_removal_lands (current : Store K V) (k : K) (m : V) (h : current k = some m) :
    applyExport current [(k, ⟨some m, none⟩)] = .ok (setKey current k none) := by
  simp [applyExport, applyOps, applyField, h]

/-- A key the local commit did not change keeps the remote's value, whatever the remote did to it. -/
theorem export_unchanged_key_survives (current : Store K V) (keys : List K) (before after : Store K V)
    (t : Store K V) (k : K)
    (h : applyExport current (exportOps keys before after) = .ok t) (hk : before k = after k) :
    t k = current k := by
  unfold applyExport at h
  refine remote_untouched_key_survives _ current _ current t k h ?_
  intro kop hm
  simp only [exportOps, List.mem_filterMap] at hm
  obtain ⟨j, -, hj⟩ := hm
  unfold opOf at hj
  by_cases hbj : before j = after j
  · simp [hbj] at hj
  · simp only [hbj, ite_false, Option.map_some, Option.some.injEq] at hj
    subst hj
    intro heq
    have hjk : j = k := heq
    subst hjk
    exact hbj hk

/-! ## Sources -/

/-- A source's fields: the pin, the follow flag, and every other field as one value. -/
structure Src (P R : Type) where
  pin : P
  follow : Bool
  rest : R
deriving DecidableEq, Repr

/-- `current?.follow` (`src/repo.ts:409`). -/
def remoteFollows (cur : Option (Src P R)) : Bool :=
  match cur with
  | some s => s.follow
  | none => false

/-- `cmp` (`src/repo.ts:409`): a followed source's pin moves on its own, so it stays out of the
comparison; `none` in the first place is the `pin: null`. -/
def cmpForm (follows : Bool) (d : Option (Src P R)) : Option (Option P × Bool × R) :=
  d.map fun s => (if follows then none else some s.pin, s.follow, s.rest)

/-- The `source` case (`src/repo.ts:405-413`), for a source the local commit added or removed. -/
def applySource (cur : Option (Src P R)) (op : Op (Src P R)) : Step (Src P R) :=
  if cmpForm (remoteFollows cur) cur = cmpForm (remoteFollows cur) op.now then .keep
  else if cmpForm (remoteFollows cur) cur ≠ cmpForm (remoteFollows cur) op.was then .refuse
  else .write op.now

/-- Where the remote does not follow, a source replays as any other entry, pin included. -/
theorem source_unfollowed_is_keyed (cur : Option (Src P R)) (op : Op (Src P R))
    (h : remoteFollows cur = false) :
    applySource cur op = applyKeyed cur op := by
  have inj : ∀ a b : Option (Src P R), cmpForm false a = cmpForm false b ↔ a = b := by
    intro a b
    cases a with
    | none => cases b <;> simp [cmpForm]
    | some x =>
      cases b with
      | none => simp [cmpForm]
      | some y =>
        cases x
        cases y
        simp [cmpForm]
  simp [applySource, applyKeyed, applyField, h, inj]

/-- A local removal lands on a followed source whose pin the remote moved and nothing else. -/
theorem source_removal_lands_over_moved_pin (s w : Src P R)
    (hs : s.follow = true) (hw : w.follow = true) (hr : w.rest = s.rest) :
    applySource (some s) ⟨some w, none⟩ = .write none := by
  simp [applySource, remoteFollows, cmpForm, hs, hw, hr]

/-- A local removal refuses where the remote changed another field of the followed source. -/
theorem source_followed_refuses_other_change (s w : Src P R)
    (hs : s.follow = true) (hr : s.rest ≠ w.rest) :
    applySource (some s) ⟨some w, none⟩ = .refuse := by
  simp [applySource, remoteFollows, cmpForm, hs, hr]

/-- The `source_fields` case (`src/repo.ts:414-425`): a source the remote removed refuses; otherwise
each changed field is guarded, except the ones `exempt` names. The fields are read from the running
text and the changed ones are merged over them. -/
def applyFields (exempt : K → Bool) (cur : Option (Store K V)) (ops : List (K × Op V)) :
    Res (Store K V) :=
  match cur with
  | none => .refused
  | some c => applyOps exempt c ops c

/-- A field edit refuses where the remote removed the source. -/
theorem fields_refuse_a_removed_source (exempt : K → Bool) (ops : List (K × Op V)) :
    applyFields exempt (none : Option (Store K V)) ops = .refused := rfl

/-- R2, as the code is: an exempt field (`pin`, `follow`) takes the local value over whatever the
remote holds, with no refusal, where `both_changed_refuses` would refuse any other field. -/
theorem exempt_field_overwrites_remote_change (start : Option V) (op : Op V) (h : start ≠ op.now) :
    applyField true start op = .write op.now := by
  simp [applyField, h]

/-- `deliberate` (`src/repo.ts:323`): the commit changed `follow`, or changed `pin` with no recorded
follow move from the old pin to the new one. -/
def deliberate (pinChanged followChanged hasMove : Bool) : Bool :=
  followChanged || (pinChanged && !hasMove)

/-- Line 324: a recorded move replays as a `follow` op unless the change was deliberate. -/
def emitsFollow (pinChanged followChanged hasMove : Bool) : Bool :=
  hasMove && !deliberate pinChanged followChanged hasMove

/-- A pin that moved by a recorded follow move, with `follow` untouched, replays as that move and
puts neither `pin` nor `follow` among the field ops. -/
theorem recorded_move_replays_as_follow :
    emitsFollow true false true = true ∧ deliberate true false true = false := by
  simp [emitsFollow, deliberate]

/-- A commit that changed `follow` replays `pin` and `follow` as fields, and never as a move. -/
theorem follow_change_is_deliberate (pinChanged hasMove : Bool) :
    deliberate pinChanged true hasMove = true ∧ emitsFollow pinChanged true hasMove = false := by
  simp [emitsFollow, deliberate]

/-- The `follow` case (`src/repo.ts:428-433`): the move lands only where the remote still follows
from the pin the move started at. The flag is `kept.push(op.move)`. -/
def applyFollow (cur : Option (Src P R)) (from_ to : P) : Option (Src P R) × Bool :=
  match cur with
  | none => (none, false)
  | some s =>
    if s.follow && decide (s.pin = from_) then (some { s with pin := to }, true) else (some s, false)

omit [DecidableEq R] in
/-- A follow move lands where the remote still follows from the same pin. -/
theorem follow_lands_from_same_pin (s : Src P R) (from_ to : P)
    (hf : s.follow = true) (hp : s.pin = from_) :
    applyFollow (some s) from_ to = (some { s with pin := to }, true) := by
  simp [applyFollow, hf, hp]

omit [DecidableEq R] in
/-- Elsewhere the remote's source stands as it is and the move is not kept. -/
theorem follow_stale_is_noop (s : Src P R) (from_ to : P)
    (h : s.follow = false ∨ s.pin ≠ from_) :
    applyFollow (some s) from_ to = (some s, false) := by
  rcases h with h | h <;> simp [applyFollow, h]

/-! ## Bounded exhaustive check

`applyKeyed` against a second wording of the rule, over every start, `was` and `now` drawn from an
absent entry and three values: 64 inputs. -/

def boundVals : List (Option Nat) := [none, some 0, some 1, some 2]

/-- Inputs where `applyKeyed` is not: keep when the remote holds the local value, else write when
the remote still holds the previous value, else refuse. -/
def badSteps : List (Option Nat × Option Nat × Option Nat) :=
  boundVals.flatMap fun s => boundVals.flatMap fun w => boundVals.filterMap fun n =>
    let want : Step Nat := if s = n then .keep else if s = w then .write n else .refuse
    if applyKeyed s ⟨w, n⟩ = want then none else some (s, w, n)

#eval badSteps
#guard badSteps.isEmpty
#guard boundVals.length ^ 3 == 64
-- The bound reaches all three outcomes.
#guard applyKeyed (some 0) ⟨some 0, some 1⟩ = Step.write (some 1)
#guard applyKeyed (some 1) ⟨some 0, some 1⟩ = Step.keep
#guard applyKeyed (some 2) ⟨some 0, some 1⟩ = Step.refuse

/-! ## Vectors

The cases of `tests/replay-entries.test.ts`, `tests/c4-replay-ops.test.ts` and
`tests/sources/follow-replay.test.ts`, with entry values as strings. -/

def noExempt : String → Bool := fun _ => false

/-- A table from its entries. -/
def table (es : List (String × String)) : Store String String := fun k => es.lookup k

/-- The table after the commits, read back at the named keys. -/
def readBack (remote : Store String String) (commits : List (List (String × Op String)))
    (keys : List String) : List (Option String) :=
  keys.map (landed noExempt remote commits)

-- "replay composes edits to different entries": the remote revoked one, the local commit denied two.
#guard readBack (table [("two", "all")]) [[("two", ⟨some "all", some "nowhere"⟩)]] ["one", "two"]
  == [none, some "nowhere"]
-- "replay adds a new entry beside the remote's".
#guard readBack (table [("one", "nowhere")]) [[("two", ⟨none, some "claude"⟩)]] ["one", "two"]
  == [some "nowhere", some "claude"]
-- "an entry both sides changed parks the device and leaves both files as they are".
#guard readBack (table [("one", "theirs"), ("two", "all")])
    [[("two", ⟨some "all", some "nowhere"⟩), ("one", ⟨some "all", some "mine"⟩)]] ["one", "two"]
  == [some "theirs", some "all"]
-- A refusal in a later commit drops the earlier commit's change too.
#guard readBack (table [("one", "theirs"), ("two", "all")])
    [[("two", ⟨some "all", some "nowhere"⟩)], [("one", ⟨some "all", some "mine"⟩)]] ["one", "two"]
  == [some "theirs", some "all"]
-- Both sides made the same change: nothing to write, nothing refused.
#guard readBack (table [("one", "nowhere")]) [[("one", ⟨some "all", some "nowhere"⟩)]] ["one"]
  == [some "nowhere"]
-- A second commit reads what the first one left.
#guard readBack (table [("one", "all")])
    [[("one", ⟨some "all", some "claude"⟩)], [("one", ⟨some "claude", some "nowhere"⟩)]] ["one"]
  == [some "nowhere"]

-- "keeps a local mcp removal": the definition op only checks.
#guard applyDef (some "ctx") ⟨some "ctx", none⟩ = Step.keep
-- "refuses instead of overwriting a remote change to the same definition".
#guard applyDef (some "ctx --theirs") ⟨some "ctx", some "ctx --mine"⟩ = Step.refuse
-- "refuses a local removal when the remote changed the definition".
#guard applyDef (some "ctx --theirs") ⟨some "ctx", none⟩ = Step.refuse

/-- An export table after one local commit, read back at the named keys; `none` for a refusal. -/
def exportBack (current before after : List (String × String)) (keys : List String) :
    Option (List (Option String)) :=
  match applyExport (table current) (exportOps keys (table before) (table after)) with
  | .ok t => some (keys.map t)
  | .refused => none

-- The local commit removed `a`; the remote added `c`. Both land.
#guard exportBack [("a", "link"), ("b", "copy"), ("c", "link")] [("a", "link"), ("b", "copy")]
    [("b", "copy")] ["a", "b", "c"] == some [none, some "copy", some "link"]
-- The local commit removed `a`; the remote changed its mode. The removal refuses.
#guard exportBack [("a", "copy")] [("a", "link")] [] ["a"] == none
-- Both sides removed `a`.
#guard exportBack [] [("a", "link")] [] ["a"] == some [none]

def followed (pin : Nat) (rest : String := "lib") : Src Nat String := ⟨pin, true, rest⟩
def unfollowed (pin : Nat) (rest : String := "lib") : Src Nat String := ⟨pin, false, rest⟩

-- "keeps a local source removal when the remote only moved the pin of a followed source".
#guard applySource (some (followed 2)) ⟨some (followed 1), none⟩ = Step.write none
-- "refuses a local source removal when the remote only moved the pin of a source that is not followed".
#guard applySource (some (unfollowed 2)) ⟨some (unfollowed 1), none⟩ = Step.refuse
-- "refuses a local source removal when the remote changed the source".
#guard applySource (some (unfollowed 1 "theirs")) ⟨some (unfollowed 1), none⟩ = Step.refuse
-- "refuses a source both sides added with different definitions".
#guard applySource (some (unfollowed 1 "theirs")) ⟨none, some (unfollowed 1 "mine")⟩ = Step.refuse

/-- A source's fields as a table, for the `source_fields` vectors. -/
def pinOrFollow : String → Bool := fun k => k == "pin" || k == "follow"

def fieldsBack (cur : Option (List (String × String))) (ops : List (String × Op String))
    (keys : List String) : Option (List (Option String)) :=
  match applyFields pinOrFollow (cur.map table) ops with
  | .ok t => some (keys.map t)
  | .refused => none

-- "refuses a local source edit when the remote removed the source".
#guard fieldsBack none [("repo", ⟨some "lib", some "lib-mine"⟩)] ["repo"] == none
-- A field the remote changed too refuses.
#guard fieldsBack (some [("ref", "theirs"), ("pin", "a")]) [("ref", ⟨some "main", some "mine"⟩)]
    ["ref"] == none
-- R2: a pin both sides set on purpose takes the local value.
#guard fieldsBack (some [("ref", "main"), ("pin", "b")]) [("pin", ⟨some "a", some "c"⟩)]
    ["ref", "pin"] == some [some "main", some "c"]

-- "a rejected push replays a follow move": it lands from the pin it started at.
#guard applyFollow (some (followed 1)) 1 2 == (some (followed 2), true)
-- The remote moved the pin itself: its pin stands.
#guard applyFollow (some (followed 3)) 1 2 == (some (followed 3), false)
-- "... instead of rebasing it onto a source the remote stopped following".
#guard applyFollow (some (unfollowed 1)) 1 2 == (some (unfollowed 1), false)
-- The remote removed the source.
#guard applyFollow (none : Option (Src Nat String)) 1 2 == (none, false)

end PolicyReplay
