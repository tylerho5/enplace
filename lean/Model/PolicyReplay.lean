/-
Sequential algebra of enplace's semantic commit replay.

When a device's own commits cannot be rebased onto the remote, `pull` decomposes each local
commit's policy file into `ReplayOp`s, one per entry the commit changed, and applies them to the
remote file. Every op carries the entry's value before the commit (`was`) and after it. An entry
only the local commit changed takes the local value. An entry both sides changed the same way is
left alone. An entry both sides changed differently refuses the whole replay, and so does a commit
that changed a part of the policy no op covers. The one exemption is a source's pin that the remote
moved only by its own recorded follow moves: a deliberate local source update lands over it. A refusal
leaves the device parked and neither file overwritten.

Sources this model follows:
- src/repo.ts
  - 159-175 `FollowMove`, `mergeMoves`: a pin move a sync made on its own, recorded in the commit's
    `Enplace-Follow` trailer, and the merge that keeps one move per source (`Move`, `mergeMoves`).
  - 280-291 `type ReplayOp`: `reach`, `repo_copy`, `group`, `mcp`, `skill`, `hook_removal`,
    `mcp_ignore`, `export`, `source`, `source_fields`, `follow`.
  - 293-295 `canon`: the equality every guard uses. The model writes it as `=`.
  - 298-302 `agentAt`, `ignoreAt`: the ignore list of an agent, null where the policy lacks the agent.
    305-312 `unreplayed`: the policy without the parts that have ops, which leaves `min_version`,
    `dashboard`, every agent setting but the ignore list, and any table added later
    (`unreplayedChanged`).
  - 314-387 `opsBetween`: throws where `unreplayed` differs (317), then one op per entry whose value
    differs between the commit's parent and the commit (`opOf`, `tableOps`, `opsBetween`). 318-322 an
    ignore list (`ignoreOps`). 323-329 a hook, where a commit that defines or changes one throws
    (`hookOp`). 347-363 a source both sides of the commit hold replays per field, and a pin change
    replays either as a recorded follow move or as a deliberate `pin` and `follow` pair (`deliberate`,
    `emitsFollow`, `fieldOps`). 379-385 an export replays per key, a removed key as null.
  - 391-484 `applyOp`. 400-417 `reach`, `repo_copy` and `group` (`applyKeyed`). 418-429 `mcp` and
    `skill`, where a removed definition only checks and the reach op that follows deletes the entry
    (`applyDef`). 431-435 `hook_removal`, check-only too (`applyHook`). 436-441 `mcp_ignore`
    (`applyKeyed`). 442-452 `export` (`applyExport`). 453-461 `source`, which leaves the pin out of
    the comparison when the remote follows (`applySource`). 462-474 `source_fields`, which guards
    every field (`applyFields`) and lets a pin the remote only followed pass the guard (468-470,
    `followedFrom`, `followedPin`, `guardedOp`). 477-482 `follow` (`applyFollow`).
  - 524-583 `planReplay` and its body `replayPlan`: each commit's ops read the remote policy as it stood
    before that commit (`start`, 570) and write into the running text (`applyOps`, `replay`, `replayCommit`,
    `replayPolicy`); any refusal returns null, and line 218 then builds nothing, so the branch stays
    where it was (`landed`). 545 merges the moves of the remote's commits since the merge base, and 556
    the moves of the local commits up to and including the one being replayed.
- src/policy/edit.ts
  - 242 `setReach`, 282 `setRepoCopy`, 307 `setGroup`, 319 `defineItem`, 404 `setMcpIgnore`,
    441 `writeSource`, 468 `setExport`: each writes one entry and leaves every other entry's value as it was. The
    model takes that as given (`setKey`).

Assumptions:
- A policy table is a map from a key to an optional value (`Store`); `none` is an absent entry, and
  for an export key it is the `null` of lines 379-385. Values are compared with `=`, standing for
  `canon` and `sameReach`. `sameReach` compares the written form (`src/policy/reach.ts:315`), so two
  reaches that mean the same and are written differently are different values here, as in the code.
- One commit holds at most one op per key of one table, which is what `opsBetween` emits.
- The tables are independent. The places the code couples them are outside the model: a removed source
  drops its own reach op (`wholeSource`, lines 346-353 and 372), and a removed definition or hook
  relies on the reach op that follows it (lines 330 and 430).
- `Policy` splits an agent in two: `ignore` is `ignoreAt`, and `settings` is the rest of its table. Both
  are `none` where the policy lacks the agent (`Policy.wf`). A default agent (`DEFAULT_ACTIVE`) with no
  table counts as present with an empty ignore list, as `agentAt` reads it. `entries` stands for the
  tables whose ops write their entry directly: `reach`, `repo_copy`, `groups` and the export keys. The
  definitions (`mcp`, `skills`) and the sources have their own sections and are not fields of `Policy`.
- A list of keys stands for `Object.keys` of both sides of the commit, so a theorem about a key asks
  for it to be in the list.
- In the `source` and `follow` ops a source is its `pin`, its `follow` flag and the rest of its fields
  taken as one value (`Src`). In the `source_fields` op it is a table of its fields (`Field`).
- A list of `Move`s holds one source's moves, oldest first, over all the commits lines 545 and 556 merge.
  `mergeMoves` keeps at most one move per alias, so for one source it is an optional move.
- The remote's pin moves that carry no trailer are deliberate. The model does not derive that from the
  remote's history: a theorem about a deliberate remote pin says how the recorded moves miss it.

Known gap in the code, outside the model and not proved away, reproduced through `pull` with two clones:
line 563 skips a commit whose parent policy does not parse. When both devices repair a policy that did
not parse, and the local repair also edits an entry, the replay lands the remote text and that edit is
gone with nothing reported. The model's commits all have a parent that parses.

Outside the model: TOML text and comments, the other parse errors (`planReplay` refuses on a commit or
a result that does not parse, lines 561 and 577), the inline-table case where `setMcpIgnore` throws and
the replay refuses, `libraryAt` and `repoSkillsAt`, the non-policy files a commit carries, the rebase
that runs first, and git mechanics, which `tla/ReplayTransaction.tla` covers.
-/

namespace PolicyReplay

variable {K V P R : Type} [DecidableEq K] [DecidableEq V] [DecidableEq P] [DecidableEq R]

/-! ## One entry -/

/-- A `ReplayOp` for one entry: its value before the local commit and after it; `none` is an
absent entry (`src/repo.ts:280-291`). -/
structure Op (V : Type) where
  was : Option V
  now : Option V
deriving DecidableEq, Repr

/-- `opsBetween` for one key (`src/repo.ts:314-387`): an op only where the commit changed the entry. -/
def opOf (before after : Option V) : Option (Op V) :=
  if before = after then none else some ⟨before, after⟩

/-- What `applyOp` does with one entry: return the text as it is, write a value, or throw. -/
inductive Step (V : Type) where
  | keep
  | write (v : Option V)
  | refuse
deriving DecidableEq, Repr

/-- The guard the keyed cases of `applyOp` share (`src/repo.ts:400-441`): the remote already holds the
local value, the remote changed the entry too, or the local value lands. -/
def applyKeyed (start : Option V) (op : Op V) : Step V :=
  if start = op.now then .keep
  else if start ≠ op.was then .refuse
  else .write op.now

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
  simp [applyKeyed, hne]

/-- An entry both sides changed the same way is left alone. -/
theorem same_change_is_noop (start : Option V) (op : Op V) (h : start = op.now) :
    applyKeyed start op = .keep := by
  simp [applyKeyed, h]

/-- An entry both sides changed differently refuses. -/
theorem both_changed_refuses (start : Option V) (op : Op V)
    (h1 : start ≠ op.was) (h2 : start ≠ op.now) :
    applyKeyed start op = .refuse := by
  simp [applyKeyed, h1, h2]

/-- Replaying an op on its own result changes nothing. -/
theorem replay_idempotent (start : Option V) (op : Op V) (h : applyKeyed start op ≠ .refuse) :
    applyKeyed ((applyKeyed start op).after start) op = .keep := by
  unfold applyKeyed at *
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
deriving DecidableEq

/-- One commit's ops on one table (`src/repo.ts:570-578`): every op reads `start`, the remote policy
before this commit's ops, and writes into the running text. -/
def applyOps (start : Store K V) : List (K × Op V) → Store K V → Res (Store K V)
  | [], text => .ok text
  | (k, op) :: rest, text =>
    match applyKeyed (start k) op with
    | .refuse => .refused
    | .keep => applyOps start rest text
    | .write v => applyOps start rest (setKey text k v)

/-- The commits in order (`src/repo.ts:555-579`): each starts from the text the previous one left. -/
def replay : List (List (K × Op V)) → Store K V → Res (Store K V)
  | [], text => .ok text
  | c :: cs, text =>
    match applyOps text c text with
    | .refused => .refused
    | .ok t => replay cs t

/-- What the branch holds afterwards (`src/repo.ts:218-220`): the replayed text, or the remote's own
text when the replay refused and nothing was built. -/
def landed (remote : Store K V) (commits : List (List (K × Op V))) : Store K V :=
  match replay commits remote with
  | .ok t => t
  | .refused => remote

/-- A key no op names keeps the value it had: the remote's other entries survive a replay. -/
theorem remote_untouched_key_survives (start : Store K V)
    (ops : List (K × Op V)) (text t : Store K V) (k : K)
    (h : applyOps start ops text = .ok t) (hk : ∀ kop ∈ ops, kop.1 ≠ k) :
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
theorem distinct_keys_commute (start : Store K V) (a b : K × Op V)
    (text : Store K V) (hk : a.1 ≠ b.1) :
    applyOps start [a, b] text = applyOps start [b, a] text := by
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
  cases applyKeyed (start ka) oa <;> cases applyKeyed (start kb) ob <;>
    simp [hset]

/-- One op whose entry both sides changed differently refuses the commit's ops. -/
private theorem applyOps_refuses (start : Store K V) (ops : List (K × Op V)) (k : K) (op : Op V)
    (hmem : (k, op) ∈ ops) (h1 : start k ≠ op.was) (h2 : start k ≠ op.now) :
    ∀ text, applyOps start ops text = .refused := by
  induction ops with
  | nil => simp at hmem
  | cons kop rest ih =>
    intro text
    obtain ⟨j, o⟩ := kop
    simp only [applyOps]
    rcases List.mem_cons.mp hmem with heq | hin
    · cases heq
      simp [applyKeyed, h1, h2]
    · split <;> simp [ih hin]

/-- One entry both sides changed differently refuses the whole replay, and the branch keeps the
remote's text: no other op of that commit, and no later commit, lands. -/
theorem refusal_changes_nothing (remote : Store K V) (c : List (K × Op V))
    (cs : List (List (K × Op V))) (k : K) (op : Op V)
    (hmem : (k, op) ∈ c)
    (h1 : remote k ≠ op.was) (h2 : remote k ≠ op.now) :
    landed remote (c :: cs) = remote := by
  simp [landed, replay, applyOps_refuses remote c k op hmem h1 h2]

/-- The ops for one table (`src/repo.ts:364-386`): one per key whose value the commit changed. -/
def tableOps (keys : List K) (before after : Store K V) : List (K × Op V) :=
  keys.filterMap fun k => (opOf (before k) (after k)).map fun op => (k, op)

omit [DecidableEq K] in
private theorem mem_tableOps (keys : List K) (before after : Store K V) (k : K) (op : Op V) :
    (k, op) ∈ tableOps keys before after ↔ k ∈ keys ∧ before k ≠ after k ∧ op = ⟨before k, after k⟩ := by
  simp only [tableOps, List.mem_filterMap, opOf]
  constructor
  · rintro ⟨j, hj, h⟩
    by_cases hb : before j = after j
    · simp [hb] at h
    · simp only [hb, ite_false, Option.map_some, Option.some.injEq, Prod.mk.injEq] at h
      obtain ⟨rfl, rfl⟩ := h
      exact ⟨hj, hb, rfl⟩
  · rintro ⟨hk, hb, rfl⟩
    exact ⟨k, hk, by simp [hb]⟩

/-- Ops that did not refuse leave every key they name at its local value, when all ops on one key agree. -/
private theorem applyOps_lands (start : Store K V) (k : K) (v : Option V) :
    ∀ (ops : List (K × Op V)) (text t : Store K V), applyOps start ops text = .ok t →
      (∀ op, (k, op) ∈ ops → op.now = v) →
      (text k = v ∨ (text k = start k ∧ ∃ op, (k, op) ∈ ops)) → t k = v
  | [], text, t, h, _, hs => by
    simp only [applyOps, Res.ok.injEq] at h
    subst h
    rcases hs with hs | ⟨-, op, hop⟩
    · exact hs
    · simp at hop
  | (j, o) :: rest, text, t, h, hall, hs => by
    have hall' : ∀ op, (k, op) ∈ rest → op.now = v := fun op hm => hall op (List.mem_cons_of_mem _ hm)
    simp only [applyOps] at h
    by_cases hj : j = k
    · subst hj
      have ho : o.now = v := hall o List.mem_cons_self
      cases hstep : applyKeyed (start j) o with
      | refuse => simp [hstep] at h
      | keep =>
        simp only [hstep] at h
        have hv : start j = v := by
          unfold applyKeyed at hstep
          split at hstep
          · rename_i h1
            rw [h1, ho]
          · split at hstep <;> cases hstep
        exact applyOps_lands start j v rest text t h hall'
          (Or.inl (hs.elim id fun hs => hs.1.trans hv))
      | write u =>
        simp only [hstep] at h
        have hu : u = v := by
          unfold applyKeyed at hstep
          split at hstep
          · cases hstep
          · split at hstep <;> cases hstep
            exact ho
        exact applyOps_lands start j v rest _ t h hall' (Or.inl (by simp [setKey, hu]))
    · have hs' : text k = v ∨ (text k = start k ∧ ∃ op, (k, op) ∈ rest) := by
        rcases hs with hs | ⟨hs, op, hop⟩
        · exact Or.inl hs
        · refine Or.inr ⟨hs, op, ?_⟩
          rcases List.mem_cons.mp hop with heq | hin
          · exact absurd (congrArg Prod.fst heq).symm hj
          · exact hin
      split at h
      · cases h
      · exact applyOps_lands start k v rest text t h hall' hs'
      · refine applyOps_lands start k v rest _ t h hall' ?_
        simpa [setKey, Ne.symm hj] using hs'

/-- Ops that each find their entry at its value before the commit, or at the local value, do not refuse. -/
private theorem applyOps_ok (start : Store K V) :
    ∀ (ops : List (K × Op V)) (text : Store K V),
      (∀ kop ∈ ops, start kop.1 = kop.2.was ∨ start kop.1 = kop.2.now) → ∃ t, applyOps start ops text = .ok t
  | [], text, _ => ⟨text, rfl⟩
  | (k, op) :: rest, text, h => by
    have hrest : ∀ kop ∈ rest, start kop.1 = kop.2.was ∨ start kop.1 = kop.2.now :=
      fun kop hm => h kop (List.mem_cons_of_mem _ hm)
    simp only [applyOps]
    cases hstep : applyKeyed (start k) op with
    | refuse =>
      have hk := h (k, op) List.mem_cons_self
      simp only at hk
      unfold applyKeyed at hstep
      rcases hk with hk | hk <;> simp [hk] at hstep
      split at hstep <;> cases hstep
    | keep => exact applyOps_ok start rest text hrest
    | write v => exact applyOps_ok start rest _ hrest

/-- A table whose ops did not refuse holds the local value at every key the commit changed and the
remote's value at every other key. -/
private theorem tableOps_result (start t : Store K V) (keys : List K) (before after : Store K V)
    (ops : List (K × Op V)) (hops : ∀ kop ∈ ops, kop ∈ tableOps keys before after)
    (h : applyOps start ops start = .ok t) (k : K) :
    ((∃ op, (k, op) ∈ ops) → t k = after k) ∧ (before k = after k → t k = start k) := by
  constructor
  · intro hex
    refine applyOps_lands start k (after k) ops start t h ?_ (Or.inr ⟨rfl, hex⟩)
    intro op hm
    have := ((mem_tableOps keys before after k op).mp (hops _ hm)).2.2
    rw [this]
  · intro heq
    refine remote_untouched_key_survives start ops start t k h ?_
    rintro ⟨j, op⟩ hm rfl
    exact ((mem_tableOps keys before after j op).mp (hops _ hm)).2.1 heq

/-! ## Definitions (`mcp`, `skill`) -/

/-- The `mcp` and `skill` cases (`src/repo.ts:418-429`): the guard of `applyKeyed`, and then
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
  simp [applyDef, applyKeyed, hn, hne]

/-- A local definition removal writes nothing itself; the reach op that follows deletes the entry. -/
theorem definition_removal_is_check_only (start : Option V) (op : Op V)
    (h : start = op.was) (hn : op.now = none) :
    applyDef start op = .keep := by
  subst h
  by_cases h0 : op.was = none <;> simp [applyDef, applyKeyed, hn, h0]

/-- A definition both sides changed differently refuses, a local removal included. -/
theorem definition_conflict_refuses (start : Option V) (op : Op V)
    (h1 : start ≠ op.was) (h2 : start ≠ op.now) :
    applyDef start op = .refuse := by
  simp [applyDef, applyKeyed, h1, h2]

/-! ## Exports -/

/-- An unchanged entry has no op. -/
theorem unchanged_entry_has_no_op (v : Option V) : opOf v v = none := by
  simp [opOf]

/-- A changed entry's op carries the value before the commit and the value after it. -/
theorem changed_entry_op_records_both_sides (before after : Option V) (h : before ≠ after) :
    opOf before after = some ⟨before, after⟩ := by
  simp [opOf, h]

/-- The `export` case (`src/repo.ts:442-452`) on the ops of one repo's export table: each key is
guarded on its own, and the changed keys are merged over the remote's table. -/
def applyExport (current : Store K V) (ops : List (K × Op V)) : Res (Store K V) :=
  applyOps current ops current

omit [DecidableEq K] in
/-- A key the local commit removed replays as a null guarded by its previous value. -/
theorem export_removed_key_replays_as_null (keys : List K) (before after : Store K V) (k : K) (m : V)
    (hk : k ∈ keys) (hb : before k = some m) (ha : after k = none) :
    (k, (⟨some m, none⟩ : Op V)) ∈ tableOps keys before after := by
  simp only [tableOps, List.mem_filterMap]
  exact ⟨k, hk, by simp [opOf, hb, ha]⟩

/-- A null lands as a removal where the remote still holds the previous value. -/
theorem export_removal_lands (current : Store K V) (k : K) (m : V) (h : current k = some m) :
    applyExport current [(k, ⟨some m, none⟩)] = .ok (setKey current k none) := by
  simp [applyExport, applyOps, applyKeyed, h]

/-- A key the local commit did not change keeps the remote's value, whatever the remote did to it. -/
theorem export_unchanged_key_survives (current : Store K V) (keys : List K) (before after : Store K V)
    (t : Store K V) (k : K)
    (h : applyExport current (tableOps keys before after) = .ok t) (hk : before k = after k) :
    t k = current k :=
  (tableOps_result current t keys before after _ (fun _ h => h) h k).2 hk

/-! ## Sources -/

/-- A source's fields: the pin, the follow flag, and every other field as one value. -/
structure Src (P R : Type) where
  pin : P
  follow : Bool
  rest : R
deriving DecidableEq, Repr

/-- `current?.follow` (`src/repo.ts:457`). -/
def remoteFollows (cur : Option (Src P R)) : Bool :=
  match cur with
  | some s => s.follow
  | none => false

/-- `cmp` (`src/repo.ts:457`): a followed source's pin moves on its own, so it stays out of the
comparison; `none` in the first place is the `pin: null`. -/
def cmpForm (follows : Bool) (d : Option (Src P R)) : Option (Option P × Bool × R) :=
  d.map fun s => (if follows then none else some s.pin, s.follow, s.rest)

/-- The `source` case (`src/repo.ts:453-461`), for a source the local commit added or removed. -/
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
  simp [applySource, applyKeyed, h, inj]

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

/-- The fields of `SourceFields`: `pin` and `follow`, which replay together, and every other field. -/
inductive Field (K : Type) where
  | pin
  | follow
  | other (name : K)
deriving DecidableEq, Repr

/-! ### Recorded follow moves -/

/-- `FollowMove` (`src/repo.ts:159`) for one source: a pin move a sync made on its own to follow a ref. -/
structure Move (V : Type) where
  from_ : V
  to : V
deriving DecidableEq, Repr

/-- `mergeMoves` (`src/repo.ts:167-175`) for one source: a move that starts where the merged one ended
extends it, and any other move replaces it. -/
def mergeMoves (merged : Option (Move V)) : List (Move V) → Option (Move V)
  | [] => merged
  | m :: ms =>
    match merged with
    | none => mergeMoves (some m) ms
    | some e => mergeMoves (some (if e.to = m.from_ then ⟨e.from_, m.to⟩ else m)) ms

/-- The moves lead from pin `p` to pin `q`, each starting where the one before it ended. -/
def isRun (p : V) : List (Move V) → V → Prop
  | [], q => p = q
  | m :: ms, q => m.from_ = p ∧ isRun m.to ms q

private theorem run_extends (s q : V) : ∀ (ms : List (Move V)) (p : V), isRun p ms q →
    mergeMoves (some ⟨s, p⟩) ms = some ⟨s, q⟩
  | [], p, h => by
    simp only [isRun] at h
    simp [mergeMoves, h]
  | m :: ms, p, h => by
    simp only [isRun] at h
    simp only [mergeMoves, h.1, ite_true]
    exact run_extends s q ms m.to h.2

/-- An unbroken run of moves merges to the one move from its first pin to its last. A run that starts
somewhere other than where the moves before it ended forgets them, so the merged move starts after the
last pin change no move recorded. -/
theorem moves_merge_to_their_last_run (prev : Option (Move V)) (p q : V) (ms : List (Move V))
    (hne : ms ≠ []) (hrun : isRun p ms q) (hprev : ∀ e, prev = some e → e.to ≠ p) :
    mergeMoves prev ms = some ⟨p, q⟩ := by
  cases ms with
  | nil => exact absurd rfl hne
  | cons m ms =>
    obtain ⟨from_, to⟩ := m
    simp only [isRun] at hrun
    obtain ⟨rfl, hrun⟩ := hrun
    cases prev with
    | none => exact run_extends from_ q ms to hrun
    | some e =>
      simp only [mergeMoves, hprev e rfl, ite_false]
      exact run_extends from_ q ms to hrun

private theorem mergeMoves_append (ys : List (Move V)) : ∀ (xs : List (Move V)) (prev : Option (Move V)),
    mergeMoves prev (xs ++ ys) = mergeMoves (mergeMoves prev xs) ys
  | [], _ => rfl
  | x :: xs, prev => by
    cases prev <;> simp [mergeMoves, mergeMoves_append ys xs]

/-- `followedFrom` (`src/repo.ts:468`): the pin a remote move started at is the one the local commit
started from, or the one an unpushed local move started at on its way there. -/
def followedFrom (was : Option V) (localMove : Option (Move V)) (start : V) : Bool :=
  decide (some start = was) || localMove.any fun m => decide (m.from_ = start ∧ some m.to = was)

/-- `followed` (`src/repo.ts:469`) for the pin: the remote's merged move ends at the remote's pin and
started where `followedFrom` accepts. -/
def followedPin (cur was : Option V) (localMoves remoteMoves : List (Move V)) : Bool :=
  (mergeMoves none remoteMoves).any fun m =>
    decide (some m.to = cur) && followedFrom was (mergeMoves none localMoves) m.from_

/-- Line 470: `!followed && current ≠ was` refuses. A followed pin passes whatever `was` holds, which is
the guard of `applyKeyed` with the remote's own pin as `was`. Every other field keeps its `was`. -/
def guardedOp (cur : Store (Field K) V) (localMoves remoteMoves : List (Move V)) :
    Field K × Op V → Field K × Op V
  | (.pin, op) => (.pin, if followedPin (cur .pin) op.was localMoves remoteMoves then ⟨cur .pin, op.now⟩ else op)
  | kop => kop

/-- The `source_fields` case (`src/repo.ts:462-474`): a source the remote removed refuses; otherwise
each field is guarded, `follow` like any other and `pin` with its exemption. The fields are read from the
running text and the changed ones are merged over them. -/
def applyFields (cur : Option (Store (Field K) V)) (localMoves remoteMoves : List (Move V))
    (ops : List (Field K × Op V)) : Res (Store (Field K) V) :=
  match cur with
  | none => .refused
  | some c => applyOps c (ops.map (guardedOp c localMoves remoteMoves)) c

/-- A field edit refuses where the remote removed the source. -/
theorem fields_refuse_a_removed_source (localMoves remoteMoves : List (Move V)) (ops : List (Field K × Op V)) :
    applyFields (none : Option (Store (Field K) V)) localMoves remoteMoves ops = .refused := rfl

omit [DecidableEq K] in
/-- An op the exemption does not touch reaches the guard as it is. -/
private theorem mem_guarded (cur : Store (Field K) V) (localMoves remoteMoves : List (Move V))
    (ops : List (Field K × Op V)) (f : Field K) (op : Op V) (hmem : (f, op) ∈ ops)
    (hpin : f = .pin → followedPin (cur .pin) op.was localMoves remoteMoves = false) :
    (f, op) ∈ ops.map (guardedOp cur localMoves remoteMoves) := by
  refine List.mem_map.mpr ⟨(f, op), hmem, ?_⟩
  cases f with
  | pin => simp [guardedOp, hpin rfl]
  | follow => rfl
  | other n => rfl

/-- `deliberate` (`src/repo.ts:359`): the commit changed `follow`, or changed `pin` with no recorded
follow move from the old pin to the new one. -/
def deliberate (pinChanged followChanged hasMove : Bool) : Bool :=
  followChanged || (pinChanged && !hasMove)

/-- Line 360: a recorded move replays as a `follow` op unless the change was deliberate. -/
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

/-- The `source_fields` op of a source both sides of the commit hold (`src/repo.ts:357-362`): each changed
field, and `pin` with `follow`, changed or not, when either changed deliberately. -/
def fieldOps (names : List K) (before after : Store (Field K) V) (hasMove : Bool) : List (Field K × Op V) :=
  tableOps (names.map .other) before after ++
    if deliberate (decide (before .pin ≠ after .pin)) (decide (before .follow ≠ after .follow)) hasMove then
      [(.pin, ⟨before .pin, after .pin⟩), (.follow, ⟨before .follow, after .follow⟩)]
    else []

/-- A local change to any field of a source refuses when the remote changed that field to a different
value, `pin` and `follow` included. Two pins are decided elsewhere: a local pin that moved by a recorded
follow move, which `applyFollow` decides, and a remote pin that only followed
(`deliberate_edit_lands_over_follow_moves`). -/
theorem source_field_conflict_refuses (names : List K) (before after cur : Store (Field K) V)
    (hasMove : Bool) (localMoves remoteMoves : List (Move V)) (f : Field K) (hname : ∀ n, f = .other n → n ∈ names)
    (hmove : f = .pin → emitsFollow (decide (before .pin ≠ after .pin)) (decide (before .follow ≠ after .follow)) hasMove = false)
    (hremote : f = .pin → followedPin (cur .pin) (before .pin) localMoves remoteMoves = false)
    (hlocal : before f ≠ after f) (h1 : cur f ≠ before f) (h2 : cur f ≠ after f) :
    applyFields (some cur) localMoves remoteMoves (fieldOps names before after hasMove) = .refused := by
  refine applyOps_refuses cur _ f ⟨before f, after f⟩ (mem_guarded _ _ _ _ _ _ ?_ ?_) h1 h2 cur
  · cases f with
    | other n =>
      refine List.mem_append_left _ ((mem_tableOps _ _ _ _ _).mpr ⟨?_, hlocal, rfl⟩)
      exact List.mem_map.mpr ⟨n, hname n rfl, rfl⟩
    | pin =>
      refine List.mem_append_right _ ?_
      have hd : deliberate (decide (before .pin ≠ after .pin)) (decide (before .follow ≠ after .follow)) hasMove = true := by
        have := hmove rfl
        cases hasMove <;> simp_all [emitsFollow, deliberate]
      rw [ite_eq_left hd]
      simp
    | follow =>
      refine List.mem_append_right _ ?_
      simp [deliberate, hlocal]
  · rintro rfl
    exact hremote rfl

/-- A deliberate edit replays `pin` and `follow` as one pair, so it also refuses when the remote changed
the one of the two that the local commit left alone. No recorded move excuses a changed `follow`. -/
theorem deliberate_edit_guards_pin_and_follow (names : List K) (before after cur : Store (Field K) V)
    (hasMove : Bool) (localMoves remoteMoves : List (Move V)) (f : Field K) (hf : f = .pin ∨ f = .follow)
    (hd : deliberate (decide (before .pin ≠ after .pin)) (decide (before .follow ≠ after .follow)) hasMove = true)
    (hremote : f = .pin → followedPin (cur .pin) (before .pin) localMoves remoteMoves = false)
    (h1 : cur f ≠ before f) (h2 : cur f ≠ after f) :
    applyFields (some cur) localMoves remoteMoves (fieldOps names before after hasMove) = .refused := by
  refine applyOps_refuses cur _ f ⟨before f, after f⟩
    (mem_guarded _ _ _ _ _ _ (List.mem_append_right _ ?_) ?_) h1 h2 cur
  · rw [ite_eq_left hd]
    rcases hf with rfl | rfl <;> simp
  · rintro rfl
    exact hremote rfl

omit [DecidableEq K] in
private theorem mem_fieldOps (names : List K) (before after : Store (Field K) V) (hasMove : Bool)
    (f : Field K) (op : Op V) (h : (f, op) ∈ fieldOps names before after hasMove) :
    op = ⟨before f, after f⟩ := by
  rcases List.mem_append.mp h with h | h
  · exact ((mem_tableOps _ _ _ _ _).mp h).2.2
  · split at h
    · simp only [List.mem_cons, Prod.mk.injEq, List.not_mem_nil, or_false] at h
      rcases h with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ <;> rfl
    · simp at h

/-- A deliberate source update lands over a pin the remote only followed. The remote's recorded moves lead
in one run from `base` to the remote's pin, and `base` is the pin the local commit started from, or the
pin an unpushed run of local moves left on its way there. The local `pin` and `follow` both land, as long
as the remote left every other field, `follow` included, where the commit found it or as the commit set it. -/
theorem deliberate_edit_lands_over_follow_moves (names : List K) (before after cur : Store (Field K) V)
    (hasMove : Bool) (localMoves remoteMoves : List (Move V)) (base was theirs : V)
    (hd : deliberate (decide (before .pin ≠ after .pin)) (decide (before .follow ≠ after .follow)) hasMove = true)
    (hwas : before .pin = some was) (hcur : cur .pin = some theirs)
    (hr : remoteMoves ≠ []) (hrrun : isRun base remoteMoves theirs)
    (hl : base = was ∨ (localMoves ≠ [] ∧ isRun base localMoves was))
    (hrest : ∀ f, f ≠ .pin → cur f = before f ∨ cur f = after f) :
    ∃ t, applyFields (some cur) localMoves remoteMoves (fieldOps names before after hasMove) = .ok t ∧
      t .pin = after .pin ∧ t .follow = after .follow := by
  have hrm := moves_merge_to_their_last_run none base theirs remoteMoves hr hrrun (by simp)
  have hfol : followedPin (cur .pin) (before .pin) localMoves remoteMoves = true := by
    rcases hl with rfl | ⟨hne, hlrun⟩
    · simp [followedPin, followedFrom, hrm, hcur, hwas]
    · have hlm := moves_merge_to_their_last_run none base was localMoves hne hlrun (by simp)
      simp [followedPin, followedFrom, hrm, hlm, hcur, hwas]
  have hops : ∀ f op, (f, op) ∈ (fieldOps names before after hasMove).map (guardedOp cur localMoves remoteMoves) →
      op.now = after f ∧ (cur f = op.was ∨ cur f = op.now) := by
    intro f op hm
    obtain ⟨⟨g, o⟩, hmem, heq⟩ := List.mem_map.mp hm
    have ho := mem_fieldOps names before after hasMove g o hmem
    subst ho
    cases g with
    | pin =>
      simp only [guardedOp, hfol, ite_true, Prod.mk.injEq] at heq
      obtain ⟨rfl, rfl⟩ := heq
      exact ⟨rfl, Or.inl rfl⟩
    | follow =>
      simp only [guardedOp, Prod.mk.injEq] at heq
      obtain ⟨rfl, rfl⟩ := heq
      exact ⟨rfl, hrest _ (by simp)⟩
    | other n =>
      simp only [guardedOp, Prod.mk.injEq] at heq
      obtain ⟨rfl, rfl⟩ := heq
      exact ⟨rfl, hrest _ (by simp)⟩
  obtain ⟨t, ht⟩ := applyOps_ok cur _ cur fun kop hm => (hops kop.1 kop.2 hm).2
  have hpair : ∀ f, f = .pin ∨ f = .follow → t f = after f := by
    intro f hf
    refine applyOps_lands cur f (after f) _ cur t ht (fun op hm => (hops f op hm).1) (Or.inr ⟨rfl, ?_⟩)
    refine ⟨(guardedOp cur localMoves remoteMoves (f, ⟨before f, after f⟩)).2, List.mem_map.mpr ⟨(f, ⟨before f, after f⟩), ?_, ?_⟩⟩
    · refine List.mem_append_right _ ?_
      rw [ite_eq_left hd]
      rcases hf with rfl | rfl <;> simp
    · rcases hf with rfl | rfl <;> rfl
  exact ⟨t, ht, hpair _ (Or.inl rfl), hpair _ (Or.inr rfl)⟩

/-- A pin the remote set on purpose after its last recorded move refuses a deliberate local edit: the
moves do not end at the remote's pin. A remote with no recorded move is the case of an empty list. -/
theorem remote_pin_set_after_its_moves_refuses (names : List K) (before after cur : Store (Field K) V)
    (hasMove : Bool) (localMoves remoteMoves : List (Move V))
    (hd : deliberate (decide (before .pin ≠ after .pin)) (decide (before .follow ≠ after .follow)) hasMove = true)
    (hlast : ∀ m, remoteMoves.getLast? = some m → some m.to ≠ cur .pin)
    (h1 : cur .pin ≠ before .pin) (h2 : cur .pin ≠ after .pin) :
    applyFields (some cur) localMoves remoteMoves (fieldOps names before after hasMove) = .refused := by
  refine deliberate_edit_guards_pin_and_follow names before after cur hasMove localMoves remoteMoves .pin
    (Or.inl rfl) hd (fun _ => ?_) h1 h2
  rcases List.eq_nil_or_concat remoteMoves with rfl | ⟨ms, m, rfl⟩
  · simp [followedPin, mergeMoves]
  · have hm : some m.to ≠ cur .pin := hlast m (by simp)
    cases hp : mergeMoves none ms with
    | none => simp [followedPin, mergeMoves_append, mergeMoves, hp, hm]
    | some e =>
      by_cases he : e.to = m.from_ <;> simp [followedPin, mergeMoves_append, mergeMoves, hp, he, hm]

/-- A pin the remote set on purpose and then followed on from refuses too. The moves after that change
start at `chosen`, which is neither the pin the local commit started from nor the start of a local run
that led there. -/
theorem remote_pin_set_between_moves_refuses (names : List K) (before after cur : Store (Field K) V)
    (hasMove : Bool) (localMoves earlier later : List (Move V)) (chosen theirs : V)
    (hd : deliberate (decide (before .pin ≠ after .pin)) (decide (before .follow ≠ after .follow)) hasMove = true)
    (hne : later ≠ []) (hrun : isRun chosen later theirs)
    (hbreak : ∀ e, mergeMoves none earlier = some e → e.to ≠ chosen)
    (hwas : some chosen ≠ before .pin)
    (hlocal : ∀ m, mergeMoves none localMoves = some m → m.from_ = chosen → some m.to ≠ before .pin)
    (h1 : cur .pin ≠ before .pin) (h2 : cur .pin ≠ after .pin) :
    applyFields (some cur) localMoves (earlier ++ later) (fieldOps names before after hasMove) = .refused := by
  refine deliberate_edit_guards_pin_and_follow names before after cur hasMove localMoves (earlier ++ later) .pin
    (Or.inl rfl) hd (fun _ => ?_) h1 h2
  have hrm : mergeMoves none (earlier ++ later) = some ⟨chosen, theirs⟩ := by
    rw [mergeMoves_append]
    exact moves_merge_to_their_last_run _ chosen theirs later hne hrun hbreak
  have hfrom : followedFrom (before .pin) (mergeMoves none localMoves) chosen = false := by
    cases hm : mergeMoves none localMoves with
    | none => simp [followedFrom, hwas]
    | some m =>
      have := hlocal m hm
      simpa [followedFrom, hwas] using this
  simp [followedPin, hrm, hfrom]

/-- The `follow` case (`src/repo.ts:477-482`): the move lands only where the remote still follows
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

/-! ## The whole policy -/

/-- A policy as `opsBetween` reads it: the keyed tables, the two halves of an agent, the hooks, and
everything no op covers. -/
structure Policy (K V N S H U : Type) where
  entries : Store K V
  /-- `ignoreAt` (`src/repo.ts:299-302`). -/
  ignore : Store K N
  /-- An agent's table without its ignore list (`src/repo.ts:307-310`). -/
  settings : Store K S
  hooks : Store K H
  /-- `rest` (`src/repo.ts:306`): `min_version`, `dashboard` and any field added to `Policy` later. -/
  rest : U

variable {N S H U : Type} [DecidableEq N] [DecidableEq S] [DecidableEq H] [DecidableEq U]

/-- The policy has an agent in both halves or in neither. -/
def Policy.wf (p : Policy K V N S H U) : Prop := ∀ k, p.ignore k = none ↔ p.settings k = none

/-- `unreplayed(before) !== unreplayed(after)` (`src/repo.ts:305-317`). -/
def unreplayedChanged (keys : List K) (before after : Policy K V N S H U) : Bool :=
  decide (before.rest ≠ after.rest) || keys.any fun k => decide (before.settings k ≠ after.settings k)

/-- The `mcp_ignore` ops (`src/repo.ts:318-322`): none for an agent the commit removed. -/
def ignoreOps (keys : List K) (before after : Store K N) : List (K × Op N) :=
  (tableOps keys before after).filter fun kop => kop.2.now.isSome

/-- One hook (`src/repo.ts:323-329`): an unchanged one has no op, a removed one a check, and a commit
that defines or changes one throws. -/
def hookOp (before after : Option H) : Res (Option H) :=
  if before = after then .ok none
  else match before, after with
    | some was, none => .ok (some was)
    | _, _ => .refused

/-- The `hook_removal` case (`src/repo.ts:431-435`): refuse where the remote holds another definition,
else return the text as it is. -/
def applyHook (start : Option H) (was : H) : Step H :=
  match start with
  | some current => if current ≠ was then .refuse else .keep
  | none => .keep

/-- The hooks of one commit: true when every one has an op or needs none, and no op refuses. -/
def hooksReplay (keys : List K) (remote before after : Store K H) : Bool :=
  keys.all fun k =>
    match hookOp (before k) (after k) with
    | .refused => false
    | .ok none => true
    | .ok (some was) => decide (applyHook (remote k) was ≠ .refuse)

/-- One commit on the whole policy: `opsBetween`, then `applyOp` for each op (`src/repo.ts:564-578`). A
hook op writes nothing, and nothing writes the parts no op covers. -/
def replayCommit (keys : List K) (remote before after : Policy K V N S H U) : Res (Policy K V N S H U) :=
  if unreplayedChanged keys before after then .refused
  else if !hooksReplay keys remote.hooks before.hooks after.hooks then .refused
  else
    match applyOps remote.ignore (ignoreOps keys before.ignore after.ignore) remote.ignore,
        applyOps remote.entries (tableOps keys before.entries after.entries) remote.entries with
    | .ok ignore, .ok entries => .ok { remote with ignore, entries }
    | _, _ => .refused

/-- The commits in order, each as its parent's policy and its own (`src/repo.ts:555-579`). -/
def replayPolicy (keys : List K) :
    List (Policy K V N S H U × Policy K V N S H U) → Policy K V N S H U → Res (Policy K V N S H U)
  | [], text => .ok text
  | (before, after) :: cs, text =>
    match replayCommit keys text before after with
    | .refused => .refused
    | .ok t => replayPolicy keys cs t

omit [DecidableEq H] in
/-- A removed hook checks exactly as a removed definition does. -/
theorem hook_removal_checks_like_a_definition [DecidableEq H] (start : Option H) (was : H) :
    applyHook start was = applyDef start ⟨some was, none⟩ := by
  cases start with
  | none => simp [applyHook, applyDef, applyKeyed]
  | some c => by_cases h : c = was <;> simp [applyHook, applyDef, applyKeyed, h]

/-- An edit to a part of the policy no op covers refuses, whatever else the commit changed. -/
theorem unreplayed_edit_refuses (keys : List K) (remote before after : Policy K V N S H U)
    (h : before.rest ≠ after.rest ∨ ∃ k ∈ keys, before.settings k ≠ after.settings k) :
    replayCommit keys remote before after = .refused := by
  have hu : unreplayedChanged keys before after = true := by
    simp only [unreplayedChanged, Bool.or_eq_true, List.any_eq_true, decide_eq_true_eq]
    exact h
  simp [replayCommit, hu]

/-- One such commit refuses the whole replay, wherever it stands among the local commits. -/
theorem unreplayed_edit_refuses_the_replay (keys : List K)
    (commits : List (Policy K V N S H U × Policy K V N S H U)) (before after : Policy K V N S H U)
    (hmem : (before, after) ∈ commits)
    (h : before.rest ≠ after.rest ∨ ∃ k ∈ keys, before.settings k ≠ after.settings k) :
    ∀ remote, replayPolicy keys commits remote = .refused := by
  induction commits with
  | nil => simp at hmem
  | cons c cs ih =>
    intro remote
    obtain ⟨b, a⟩ := c
    simp only [replayPolicy]
    rcases List.mem_cons.mp hmem with heq | hin
    · cases heq
      simp [unreplayed_edit_refuses keys remote before after h]
    · split
      · rfl
      · exact ih hin _

/-- A commit that defines or changes a hook refuses. -/
theorem hook_definition_refuses (keys : List K) (remote before after : Policy K V N S H U) (k : K) (d : H)
    (hk : k ∈ keys) (ha : after.hooks k = some d) (hne : before.hooks k ≠ some d) :
    replayCommit keys remote before after = .refused := by
  have hh : hooksReplay keys remote.hooks before.hooks after.hooks = false := by
    refine List.all_eq_false.mpr ⟨k, hk, ?_⟩
    cases hb : before.hooks k <;> simp_all [hookOp]
  simp [replayCommit, hh]

/-- A local hook removal refuses where the remote changed the hook. -/
theorem hook_removal_conflict_refuses (keys : List K) (remote before after : Policy K V N S H U) (k : K)
    (was theirs : H) (hk : k ∈ keys) (hb : before.hooks k = some was) (ha : after.hooks k = none)
    (hr : remote.hooks k = some theirs) (hne : theirs ≠ was) :
    replayCommit keys remote before after = .refused := by
  have hh : hooksReplay keys remote.hooks before.hooks after.hooks = false := by
    refine List.all_eq_false.mpr ⟨k, hk, ?_⟩
    simp [hookOp, applyHook, hb, ha, hr, hne]
  simp [replayCommit, hh]

/-- An ignore list both sides changed differently refuses, and so does one for an agent the remote
removed (`remote.ignore k = none`). -/
theorem ignore_conflict_refuses (keys : List K) (remote before after : Policy K V N S H U) (k : K)
    (names : N) (hk : k ∈ keys) (ha : after.ignore k = some names) (hlocal : before.ignore k ≠ some names)
    (h1 : remote.ignore k ≠ before.ignore k) (h2 : remote.ignore k ≠ some names) :
    replayCommit keys remote before after = .refused := by
  have hmem : (k, (⟨before.ignore k, some names⟩ : Op N)) ∈ ignoreOps keys before.ignore after.ignore := by
    refine List.mem_filter.mpr ⟨(mem_tableOps _ _ _ _ _).mpr ⟨hk, ?_, ?_⟩, rfl⟩
    · rw [ha]; exact hlocal
    · rw [ha]
  have hi := applyOps_refuses remote.ignore _ k _ hmem h1 h2 remote.ignore
  simp only [replayCommit, hi]
  split
  · rfl
  · split <;> rfl

/-- What a replayed commit that did not refuse went through. -/
private theorem replayCommit_ok (keys : List K) (remote before after t : Policy K V N S H U)
    (h : replayCommit keys remote before after = .ok t) :
    unreplayedChanged keys before after = false ∧
      hooksReplay keys remote.hooks before.hooks after.hooks = true ∧
      applyOps remote.ignore (ignoreOps keys before.ignore after.ignore) remote.ignore = .ok t.ignore ∧
      applyOps remote.entries (tableOps keys before.entries after.entries) remote.entries = .ok t.entries := by
  unfold replayCommit at h
  split at h
  · cases h
  · rename_i hu
    split at h
    · cases h
    · rename_i hh
      split at h
      · rename_i i e hi he
        simp only [Res.ok.injEq] at h
        subst h
        exact ⟨by simpa using hu, by simpa using hh, hi, he⟩
      · cases h

/-- No local edit is dropped: when a commit replays, the parts no op covers were not edited, every
changed entry and ignore list holds its local value, and every changed hook is a removal the remote
does not contradict. -/
theorem replay_drops_no_edit (keys : List K) (remote before after t : Policy K V N S H U)
    (hb : before.wf) (ha : after.wf) (h : replayCommit keys remote before after = .ok t) :
    before.rest = after.rest ∧ ∀ k ∈ keys,
      before.settings k = after.settings k ∧
      (before.entries k ≠ after.entries k → t.entries k = after.entries k) ∧
      (before.ignore k ≠ after.ignore k → t.ignore k = after.ignore k) ∧
      (before.hooks k ≠ after.hooks k →
        after.hooks k = none ∧ (remote.hooks k = none ∨ remote.hooks k = before.hooks k)) := by
  obtain ⟨hu, hh, hi, he⟩ := replayCommit_ok keys remote before after t h
  simp only [unreplayedChanged, Bool.or_eq_false_iff, decide_eq_false_iff_not, ne_eq, Decidable.not_not,
    List.any_eq_false, decide_eq_true_eq] at hu
  refine ⟨hu.1, fun k hk => ⟨hu.2 k hk, ?_, ?_, ?_⟩⟩
  · intro hne
    exact (tableOps_result _ _ _ _ _ _ (fun _ h => h) he k).1
      ⟨_, (mem_tableOps _ _ _ _ _).mpr ⟨hk, hne, rfl⟩⟩
  · intro hne
    have hsome : (after.ignore k).isSome = true := by
      cases hn : after.ignore k with
      | some _ => rfl
      | none =>
        have h1 : before.settings k = none := (hu.2 k hk).trans ((ha k).mp hn)
        exact absurd ((hb k).mpr h1) (by rw [← hn]; exact hne)
    exact (tableOps_result _ _ keys before.ignore after.ignore _ (fun _ h => (List.mem_filter.mp h).1) hi k).1
      ⟨_, List.mem_filter.mpr ⟨(mem_tableOps _ _ _ _ _).mpr ⟨hk, hne, rfl⟩, hsome⟩⟩
  · intro hne
    have hk' := List.all_eq_true.mp hh k hk
    cases hbk : before.hooks k <;> cases hak : after.hooks k <;> cases hrk : remote.hooks k <;>
      simp_all [hookOp, applyHook]

/-- The remote's side survives a replay: the parts no op covers and the hooks stay as they were, and so
does every entry and ignore list the commit did not change. -/
theorem replay_keeps_remote_edits (keys : List K) (remote before after t : Policy K V N S H U)
    (h : replayCommit keys remote before after = .ok t) :
    t.rest = remote.rest ∧ t.settings = remote.settings ∧ t.hooks = remote.hooks ∧ ∀ k,
      (before.entries k = after.entries k → t.entries k = remote.entries k) ∧
      (before.ignore k = after.ignore k → t.ignore k = remote.ignore k) := by
  obtain ⟨-, -, hi, he⟩ := replayCommit_ok keys remote before after t h
  have hsame : t.rest = remote.rest ∧ t.settings = remote.settings ∧ t.hooks = remote.hooks := by
    unfold replayCommit at h
    repeat' split at h
    all_goals cases h
    exact ⟨rfl, rfl, rfl⟩
  exact ⟨hsame.1, hsame.2.1, hsame.2.2, fun k =>
    ⟨(tableOps_result _ _ _ _ _ _ (fun _ h => h) he k).2,
      (tableOps_result _ _ keys _ _ _ (fun _ h => (List.mem_filter.mp h).1) hi k).2⟩⟩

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

/-- A table from its entries. -/
def table (es : List (String × String)) : Store String String := fun k => es.lookup k

/-- The table after the commits, read back at the named keys. -/
def readBack (remote : Store String String) (commits : List (List (String × Op String)))
    (keys : List String) : List (Option String) :=
  keys.map (landed remote commits)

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
  match applyExport (table current) (tableOps keys (table before) (table after)) with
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

/-- A source's fields from its written keys. -/
def fieldTable (es : List (String × String)) : Store (Field String) String
  | .pin => es.lookup "pin"
  | .follow => es.lookup "follow"
  | .other k => es.lookup k

/-- The source after one local commit with no recorded follow move of its own, read back as `repo`, `ref`,
`pin` and `follow`; `none` for a refusal. The moves are those of the earlier local commits and of the
remote's. -/
def fieldsBack (cur : Option (List (String × String))) (before after : List (String × String))
    (localMoves remoteMoves : List (Move String) := []) : Option (List (Option String)) :=
  match applyFields (cur.map fieldTable) localMoves remoteMoves
      (fieldOps ["repo", "ref"] (fieldTable before) (fieldTable after) false) with
  | .ok t => some [t (.other "repo"), t (.other "ref"), t .pin, t .follow]
  | .refused => none

def src (pin follow : String) (ref : String := "main") (repo : String := "lib") : List (String × String) :=
  [("repo", repo), ("ref", ref), ("pin", pin), ("follow", follow)]

-- "refuses a local source edit when the remote removed the source".
#guard fieldsBack none (src "a" "false") (src "a" "false" "main" "lib-mine") == none
-- A field the remote changed too refuses.
#guard fieldsBack (some (src "a" "false" "theirs")) (src "a" "false") (src "a" "false" "mine") == none
-- "replay lands a source pin beside the remote's edit of another field".
#guard fieldsBack (some (src "a" "false" "dev")) (src "a" "false") (src "b" "false")
  == some [some "lib", some "dev", some "b", some "false"]
-- "a source pin the remote set to another commit".
#guard fieldsBack (some (src "c" "false")) (src "a" "false") (src "b" "false") == none
-- "a source pin the remote rolled back and stopped following".
#guard fieldsBack (some (src "c" "false")) (src "a" "true") (src "b" "true") == none
-- "a source pin when the remote stopped following".
#guard fieldsBack (some (src "a" "false")) (src "a" "true") (src "b" "true") == none
-- "a source follow the remote answered with another pin".
#guard fieldsBack (some (src "c" "false")) (src "a" "false") (src "a" "true") == none
-- Both sides set the same pin: nothing to write, nothing refused.
#guard fieldsBack (some (src "b" "false")) (src "a" "false") (src "b" "false")
  == some [some "lib", some "main", some "b", some "false"]

-- "a deliberate source update (...) lands over the remote's automatic follow moves": `--to`, `--no-follow`,
-- and a plain update that follows on, each over two moves.
#guard fieldsBack (some (src "e" "true")) (src "a" "true") (src "o" "false") [] [⟨"a", "d"⟩, ⟨"d", "e"⟩]
  == some [some "lib", some "main", some "o", some "false"]
#guard fieldsBack (some (src "e" "true")) (src "a" "true") (src "a" "false") [] [⟨"a", "d"⟩, ⟨"d", "e"⟩]
  == some [some "lib", some "main", some "a", some "false"]
#guard fieldsBack (some (src "e" "true")) (src "a" "true") (src "b" "true") [] [⟨"a", "d"⟩, ⟨"d", "e"⟩]
  == some [some "lib", some "main", some "b", some "true"]
-- "a deliberate source update after an unpushed follow move lands ...": one move past, and the same move
-- and then another.
#guard fieldsBack (some (src "d" "true")) (src "b" "true") (src "o" "false") [⟨"a", "b"⟩] [⟨"a", "d"⟩]
  == some [some "lib", some "main", some "o", some "false"]
#guard fieldsBack (some (src "d" "true")) (src "b" "true") (src "o" "false") [⟨"a", "b"⟩] [⟨"a", "b"⟩, ⟨"b", "d"⟩]
  == some [some "lib", some "main", some "o", some "false"]
-- "... parks when the remote moved the pin on purpose after an automatic follow move".
#guard fieldsBack (some (src "c" "false")) (src "a" "true") (src "a" "false") [] [⟨"a", "b"⟩] == none
-- The remote set the pin to `c` on purpose and followed on from there, with and without a move before it.
#guard fieldsBack (some (src "d" "true")) (src "a" "true") (src "o" "false") [] [⟨"c", "d"⟩] == none
#guard fieldsBack (some (src "d" "true")) (src "a" "true") (src "o" "false") [] [⟨"a", "b"⟩, ⟨"c", "d"⟩] == none
-- The remote followed on and then stopped following: a moved pin does not excuse the changed flag.
#guard fieldsBack (some (src "d" "false")) (src "a" "true") (src "b" "true") [] [⟨"a", "d"⟩] == none

-- "a rejected push replays a follow move": it lands from the pin it started at.
#guard applyFollow (some (followed 1)) 1 2 == (some (followed 2), true)
-- The remote moved the pin itself: its pin stands.
#guard applyFollow (some (followed 3)) 1 2 == (some (followed 3), false)
-- "... instead of rebasing it onto a source the remote stopped following".
#guard applyFollow (some (unfollowed 1)) 1 2 == (some (unfollowed 1), false)
-- The remote removed the source.
#guard applyFollow (none : Option (Src Nat String)) 1 2 == (none, false)

/-- A policy from its written tables. The agents are the ones `agentAt` finds: `claude` and `pi` are
default agents, present with no table. -/
def policy (entries : List (String × String) := []) (ignore : List (String × List String) := [])
    (settings : List (String × String) := []) (hooks : List (String × String) := [])
    (rest : String := "") : Policy String String (List String) String String String :=
  { entries := table entries
    ignore := fun k => (ignore.lookup k).or (if k = "claude" ∨ k = "pi" then some [] else none)
    settings := fun k => (settings.lookup k).or (if k = "claude" ∨ k = "pi" then some "" else none)
    hooks := table hooks
    rest }

/-- The policy after the commits, read back as entry `one`, the ignore lists of `claude` and `pi`, hook
`fmt` and the unreplayed rest; `none` for a refusal. -/
def policyBack (remote : Policy String String (List String) String String String)
    (commits : List (Policy String String (List String) String String String ×
      Policy String String (List String) String String String)) :
    Option (Option String × Option (List String) × Option (List String) × Option String × String) :=
  match replayPolicy ["one", "claude", "pi", "generic", "fmt"] commits remote with
  | .ok t => some (t.entries "one", t.ignore "claude", t.ignore "pi", t.hooks "fmt", t.rest)
  | .refused => none

-- "replay lands a local ignore", beside a remote edit no op covers.
#guard policyBack (policy (rest := "hub")) [(policy, policy (ignore := [("claude", ["x"])]))]
  == some (none, some ["x"], some [], none, "hub")
-- "replay lands a local unignore".
#guard policyBack (policy (ignore := [("claude", ["x"])])) [(policy (ignore := [("claude", ["x"])]), policy)]
  == some (none, some [], some [], none, "")
-- "ignore beside the remote's own ignore for another agent".
#guard policyBack (policy (ignore := [("pi", ["y"])])) [(policy, policy (ignore := [("claude", ["x"])]))]
  == some (none, some ["x"], some ["y"], none, "")
-- "an ignore list the remote changed too".
#guard policyBack (policy (ignore := [("claude", ["y"])])) [(policy, policy (ignore := [("claude", ["x"])]))] == none
-- "an ignore for an agent the remote removed".
#guard policyBack policy [(policy (ignore := [("generic", [])]) (settings := [("generic", "")]),
  policy (ignore := [("generic", ["x"])]) (settings := [("generic", "")]))] == none
-- "another agent setting beside an ignore", "another agent setting".
#guard policyBack policy [(policy, policy (ignore := [("claude", ["x"])]) (settings := [("claude", "file")]))] == none
#guard policyBack policy [(policy, policy (settings := [("claude", "connectors off")]))] == none
-- "a new agent", and an agent the commit removed.
#guard policyBack policy [(policy, policy (ignore := [("generic", [])]) (settings := [("generic", "")]))] == none
#guard policyBack policy [(policy (ignore := [("generic", [])]) (settings := [("generic", "")]), policy)] == none
-- "replay lands a local hook removal": the check passes and the reach op deletes the table.
#guard policyBack (policy (hooks := [("fmt", "fmt")])) [(policy (hooks := [("fmt", "fmt")]), policy)]
  == some (none, some [], some [], some "fmt", "")
-- "a hook removal the remote's edit conflicts with", "a new hook", "a changed hook".
#guard policyBack (policy (hooks := [("fmt", "fmt2")])) [(policy (hooks := [("fmt", "fmt")]), policy)] == none
#guard policyBack policy [(policy, policy (hooks := [("fmt", "fmt")]))] == none
#guard policyBack (policy (hooks := [("fmt", "fmt")]))
  [(policy (hooks := [("fmt", "fmt")]), policy (hooks := [("fmt", "fmt2")]))] == none
-- "a dashboard hub", "a min_version beside an entry edit".
#guard policyBack policy [(policy, policy (rest := "hub"))] == none
#guard policyBack policy [(policy, policy (entries := [("one", "nowhere")]) (rest := "0.1.0"))] == none
-- A later commit no op covers drops the earlier commit's edit too.
#guard policyBack policy [(policy, policy (entries := [("one", "nowhere")]))]
  == some (some "nowhere", some [], some [], none, "")
#guard policyBack policy [(policy, policy (entries := [("one", "nowhere")])),
  (policy (entries := [("one", "nowhere")]), policy (entries := [("one", "nowhere")]) (rest := "hub"))] == none

end PolicyReplay
