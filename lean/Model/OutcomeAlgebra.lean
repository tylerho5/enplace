/-!
# Outcome algebra

Model of the finite result algebra the enplace CLI relies on: the exit code a
`Result` maps to, the per-destination render step, the journal it writes, and
the command/render result merge.

Sources (enplace working tree):
- `src/output.ts:1` (`Status`), `:11-20` (`Effect.state`), `:76` (`Result.plannedExit`),
  `:155-166` (`exitCode`).
- `src/sync.ts:92-102` (`RenderOutcome`), `:712-720` (`unit`: a throwing render is a
  failed row), `:735-766` (link rows), `:864-899` (mcp rows), `:1292` (the journal maps
  every effect whose state is not `unchanged`), `:1318` (`finish`: the status).
- `src/journal.ts:28-35` (`appendJournal`: appends the events it is handed, in order).
- `src/commands/change.ts:293-310` (`planned`: `plannedExit` is 0 or 2),
  `:403-433` (`refineConfig`: a failed destination stays unchanged, and the render's
  applied rows are appended), `:489-505` (`restartNotes`).
- `src/status.ts:511`: a planned result with Needs you sets `plannedExit` to 1.

Not modelled: `sync()` returns `refused` for a skipped run (`src/sync.ts:312`), which
`statusOf` never produces; `exitCode_refused` covers its exit code. The mcp partial
write, where an applied effect is journaled while its destination's render row is
`failed` (`src/sync.ts:884-893`); a blocked journal; `restartNotes`.

Types and widths, as transcribed:
- `needsYou : Nat` is `Result.needsYou.length`. Production only tests zero/nonzero.
- `plannedExit : Nat` is `Result.plannedExit`; the declared type is `0 | 1 | 2`
  (`output.ts:76`). `planned()` emits 0 or 2 (`change.ts:301`), as does every other
  writer outside `status.ts`, and `status.ts:511`
  emits 1 when Needs you is non-empty, so a plan can exit 1. Law L3 therefore
  carries `plannedExit = 0 ∨ plannedExit = 2` as a hypothesis: "a plan never exits
  1" only holds for those values, and `plannedExit = 1` exits 1 by design.
- `exitCode` on an unset `plannedExit` is 2 in production (`output.ts:162`); the
  model makes `plannedExit` total, so that default is outside the model.
- `exitCode`, `exitOf`, `doneExit` : `Nat`, returning 0, 1, 2 or 3 as
  `output.ts:155` does (production type `0 | 1 | 2 | 3`).
- `nativeBefore`, `nativeAfter`, `wanted`, `attempted`, `ok` : `Bool`, collapsing
  the harness strings `absent` / `linked` / `enabled` / `shown` / `hidden` to
  false = absent, true = present.
- `itemId : Nat` abstracts `item: string`; journal order is list order, and
  `journal` in `Machine` is the journal's length.
- No Mathlib, no axioms, no `native_decide`.
-/

namespace OutcomeAlgebra

/-! ## Exit codes (`src/output.ts:155-166`) -/

/-- `Status` of a command result. -/
inductive Status where
  | applied
  | planned
  | noChange
  | refused
  | conflict
deriving DecidableEq, Repr, BEq

/-- The parts of a `Result` that decide its exit code. -/
structure Outcome where
  /-- `Result.status`. -/
  status : Status
  /-- `Result.needsYou.length`. -/
  needsYou : Nat
  /-- `Result.plannedExit` (`0 | 1 | 2` in production). -/
  plannedExit : Nat
deriving DecidableEq, Repr

/-- Exit code for a completed run: `1` when Needs you is non-empty, else `0`. -/
def doneExit (needsYou : Nat) : Nat := if needsYou > 0 then 1 else 0

/-- `exitCode` of `src/output.ts:155-166`: conflict 3, refused 2, planned
`plannedExit`, otherwise done. -/
def exitCode (o : Outcome) : Nat :=
  match o.status with
  | .conflict => 3
  | .refused => 2
  | .planned => o.plannedExit
  | .applied => doneExit o.needsYou
  | .noChange => doneExit o.needsYou

/-! ## Render rows (`src/sync.ts:92-102`, `:712-766`, `:864-899`) -/

/-- Per-destination render outcome. -/
inductive RowState where
  | applied
  | unchanged
  | failed
deriving DecidableEq, Repr, BEq

/-- One destination of one render: the native state before and after, what the
policy wanted, whether a write was attempted, whether it reported success, and
the state it reported. -/
structure Row where
  /-- Production's `layer` (`policy`, `config`, ...), as a tag. -/
  layer : Nat := 0
  itemId : Nat
  /-- Production's `agent`, as a tag. -/
  agent : Nat := 0
  /-- Production's `scope`, as a tag. -/
  scope : Nat := 0
  nativeBefore : Bool
  nativeAfter : Bool
  wanted : Bool
  attempted : Bool
  ok : Bool
  state : RowState
deriving DecidableEq, Repr

/-- The render step: an attempted write that succeeded and changed the native
state is `applied`; one that succeeded without a change is `unchanged`; a
failure is `failed` and leaves the native state as it was (`sync.ts:712-720`
failure row, `:749-764` applied and unchanged rows, `change.ts:425-428` where a
failed destination is rewritten to unchanged). -/
def renderRow (before wanted ok : Bool) : Row :=
  if ok ∧ before ≠ wanted then
    { itemId := 0, nativeBefore := before, nativeAfter := wanted, wanted := wanted, attempted := true, ok := true, state := .applied }
  else if ok then
    { itemId := 0, nativeBefore := before, nativeAfter := before, wanted := wanted, attempted := true, ok := true, state := .unchanged }
  else
    { itemId := 0, nativeBefore := before, nativeAfter := before, wanted := wanted, attempted := true, ok := false, state := .failed }

/-! ## Journal (`src/sync.ts:1290-1296`, `src/journal.ts:28-35`) -/

/-- Journal entries a render run writes: every effect row whose state is not
`unchanged`, which is the applied rows, in order (`sync.ts:1292`). -/
def journalOf (rows : List Row) : List Nat :=
  (rows.filter (fun r => r.state = .applied)).map (fun r => r.itemId)

/-- Spec helper: the item IDs of the applied rows, in order. -/
def appliedIds (rows : List Row) : List Nat :=
  (rows.filter (fun r => r.state = .applied)).map (fun r => r.itemId)

/-- The merge key of `change.ts:430`: `layer|item|agent|scope`. -/
def Row.key (r : Row) : Nat × Nat × Nat × Nat := (r.layer, r.itemId, r.agent, r.scope)

/-- Spec helper: the merge keys of the applied rows, in order. -/
def appliedKeys (rows : List Row) : List (Nat × Nat × Nat × Nat) :=
  (rows.filter (fun r => r.state = .applied)).map Row.key

/-- Number of applied rows. -/
def appliedCount (rows : List Row) : Nat := (rows.filter (fun r => r.state = .applied)).length

/-! ## Command/render result merge (`change.ts:403-433`, `sync.ts:735-899`) -/

/-- The command's own rows, then the render rows for items the command did not
already report (`change.ts:430-432`). The production key is
`layer|item|agent|scope`, which `Row.key` carries. Production's `seen`
set is built from every kept row, applied or not, so it also drops a render row
for an item the command reported unchanged; the model drops a render row only
when `mine` already has it as applied. -/
def mergeApplied (mine extra : List Row) : List Row :=
  mine ++ extra.filter (fun e => decide (e.state = .applied ∧ e.key ∉ appliedKeys mine))

/-! ## Status and exit of a composed run (`src/sync.ts:1318`) -/

/-- A conflict outranks completed work. `finish` computes `conflict` as
`needsYou.some(n => DEDUPED.has(n.reason_code))` (`sync.ts:1318`) and `anyApplied`
as `changed.length > 0`; the model takes both as opaque Booleans. -/
def statusOf (conflict anyApplied : Bool) : Status :=
  if conflict then .conflict
  else if anyApplied then .applied
  else .noChange

/-- Exit code of a composed run (`sync.ts:1318` then `exitCode`); `plannedExit` is
2 because `statusOf` never returns `planned`. -/
def exitOf (conflict anyApplied : Bool) (needs : Nat) : Nat :=
  exitCode { status := statusOf conflict anyApplied, needsYou := needs, plannedExit := 2 }

/-! ## Dry run (`src/commands/change.ts:293-303`) -/

/-- A rendered harness file plus the journal length. -/
structure Machine where
  /-- Native harness state: false = absent, true = present. -/
  native : Bool
  /-- Journal length. -/
  journal : Nat
deriving DecidableEq, Repr

/-- A real render writes the native file and appends a journal event. -/
def applyStep (m : Machine) (wanted : Bool) : Machine :=
  { native := wanted, journal := m.journal + 1 }

/-- `--dry-run` writes nothing and appends no journal event. -/
def dryRun (m : Machine) (_wanted : Bool) : Machine := m

/-! ## Bounded inputs -/

def bools : List Bool := [false, true]

def needsCounts : List Nat := [0, 1, 2]

def statuses : List Status := [.applied, .planned, .noChange, .refused, .conflict]

def plannedExits : List Nat := [0, 2]

/-- Every outcome the exit laws quantify over: 5 statuses × needsYou 0..2 × plannedExit 0/2. -/
def outcomes : List Outcome :=
  statuses.flatMap fun s => needsCounts.flatMap fun n => plannedExits.map fun p =>
    { status := s, needsYou := n, plannedExit := p }

/-- Every row input: before, wanted, ok ∈ {false, true}. -/
def rowInputs : List (Bool × Bool × Bool) :=
  bools.flatMap fun b => bools.flatMap fun w => bools.map fun o => (b, w, o)

def boolPairs : List (Bool × Bool) := bools.flatMap fun x => bools.map fun y => (x, y)

/-! ## Laws as `Prop`s with `Decidable` instances -/

/-- L1–L4 in one proposition: the exit code for each status. -/
def exitLaw (o : Outcome) : Prop :=
  (o.status = .conflict → exitCode o = 3) ∧
  (o.status = .refused → exitCode o = 2) ∧
  (o.status = .planned → exitCode o = o.plannedExit) ∧
  (o.status = .planned → (o.plannedExit = 0 ∨ o.plannedExit = 2) → exitCode o ≠ 1 ∧ exitCode o ≠ 3) ∧
  ((o.status = .applied ∨ o.status = .noChange) → exitCode o = (if o.needsYou > 0 then 1 else 0)) ∧
  ((o.status = .applied ∨ o.status = .noChange) → o.needsYou = 0 → exitCode o = 0)

instance (o : Outcome) : Decidable (exitLaw o) := by unfold exitLaw; infer_instance

/-- L5–L7 in one proposition: the render step's fields and states. -/
def rowLaw (before wanted ok : Bool) : Prop :=
  let r := renderRow before wanted ok
  r.nativeBefore = before ∧ r.wanted = wanted ∧ r.attempted = true ∧ r.ok = ok ∧
  (ok = true → before ≠ wanted → r.state = .applied ∧ r.nativeAfter = wanted) ∧
  (ok = true → before = wanted → r.state = .unchanged ∧ r.nativeAfter = before) ∧
  (ok = false → r.state = .failed ∧ r.nativeAfter = before) ∧
  (r.state = .applied → ok = true ∧ before ≠ wanted) ∧
  (r.state = .unchanged → ok = true ∧ before = wanted) ∧
  (r.state = .failed → ok = false)

instance (before wanted ok : Bool) : Decidable (rowLaw before wanted ok) := by
  unfold rowLaw; infer_instance

/-- L11 plus the rest of `statusOf`. -/
def statusLaw (conflict anyApplied : Bool) : Prop :=
  (conflict = true → statusOf conflict anyApplied = .conflict) ∧
  (conflict = false → anyApplied = true → statusOf conflict anyApplied = .applied) ∧
  (conflict = false → anyApplied = false → statusOf conflict anyApplied = .noChange)

instance (conflict anyApplied : Bool) : Decidable (statusLaw conflict anyApplied) := by
  unfold statusLaw; infer_instance

/-- L12 plus the rest of `exitOf`. -/
def exitOfLaw (conflict anyApplied : Bool) (needs : Nat) : Prop :=
  (conflict = true → exitOf conflict anyApplied needs = 3) ∧
  (conflict = false → exitOf conflict anyApplied needs = (if needs > 0 then 1 else 0))

instance (conflict anyApplied : Bool) (needs : Nat) : Decidable (exitOfLaw conflict anyApplied needs) := by
  unfold exitOfLaw; infer_instance

/-- `true` when the ID list has no repeats. -/
def nodupB (ids : List Nat) : Bool := ids.eraseDups.length == ids.length

/-- L8 as a check: one journal entry per applied row, in order, no repeats. -/
def journalOk (rows : List Row) : Bool :=
  (journalOf rows == appliedIds rows) &&
  ((journalOf rows).length == appliedCount rows) &&
  nodupB (journalOf rows) &&
  rows.all (fun r => !(r.state == .applied) || (journalOf rows).contains r.itemId)

/-- `true` when the key list has no repeats. -/
def nodupKeysB (ks : List (Nat × Nat × Nat × Nat)) : Bool := ks.eraseDups.length == ks.length

/-- L9–L10 as a check: mine's applied keys survive, merged keys come from mine or
extra, no repeats, and extra's new applied keys are added. -/
def mergeOk (mine extra : List Row) : Bool :=
  let merged := appliedKeys (mergeApplied mine extra)
  (appliedKeys mine).all (fun k => merged.contains k) &&
  merged.all (fun k => (appliedKeys mine).contains k || (appliedKeys extra).contains k) &&
  nodupKeysB merged &&
  (appliedKeys extra).all (fun k => (appliedKeys mine).contains k || merged.contains k)

/-! ## Composed runs and searches -/

/-- A row with the applied state and the given ID. -/
def appliedRow (before wanted : Bool) (id : Nat) : Row := { renderRow before wanted true with itemId := id }

/-- A failed row with the given ID. -/
def failedRow (before wanted : Bool) (id : Nat) : Row := { renderRow before wanted false with itemId := id }

/-- A partial run: one applied row (ID 0) and one failed row (ID 1). -/
def partialRun : List Row :=
  [appliedRow false true 0, failedRow true false 1]

/-- `deny mcp:datadog --agent claude` on a policy giving datadog everywhere: the
command's `policy` and `config` rows for claude (agent 0), then render rows for
claude, codex (1) and pi (2). -/
def datadogCommand : List Row :=
  [{ appliedRow false true 7 with layer := 0 }, { appliedRow false true 7 with layer := 1 }]

def datadogRender : List Row :=
  [0, 1, 2].map fun a => { appliedRow false true 7 with layer := 1, agent := a }

/-- Row lists the journal and merge laws search over. -/
def runs : List (List Row) :=
  [[], [appliedRow false true 0], [appliedRow true false 1],
   [{ renderRow true true true with itemId := 2 }], [failedRow false true 3],
   [appliedRow false true 0, appliedRow true false 1],
   [appliedRow false true 0, failedRow true false 1],
   [{ renderRow true true true with itemId := 2 }, appliedRow true false 1],
   [appliedRow false true 0, appliedRow true false 1, { renderRow true true true with itemId := 2 }],
   [appliedRow false true 0, failedRow true false 3, appliedRow true false 1]]

def exitViolations : List Outcome := outcomes.filter fun o => decide (¬ exitLaw o)

def rowViolations : List (Bool × Bool × Bool) := rowInputs.filter fun (b, w, ok) => decide (¬ rowLaw b w ok)

def statusViolations : List (Bool × Bool) := boolPairs.filter fun (c, a) => decide (¬ statusLaw c a)

def exitOfViolations : List (Bool × Bool × Nat) :=
  (boolPairs.flatMap fun (c, a) => needsCounts.map fun n => (c, a, n)).filter
    fun (c, a, n) => decide (¬ exitOfLaw c a n)

/-- Journal violations over the composed runs. -/
def journalViolations : List (List Row) := runs.filter fun rows => !journalOk rows

/-- Merge violations over every ordered pair of composed runs. -/
def mergeViolations : List (List Row × List Row) :=
  runs.flatMap fun mine => runs.filterMap fun extra => if mergeOk mine extra then none else some (mine, extra)

/-- Machine states for the dry-run sweep: native state × journal length 0..2. -/
def machines : List Machine :=
  bools.flatMap fun n => needsCounts.map fun j => { native := n, journal := j }

/-- Dry-run violations: any (native, journal, wanted) a dry run would change. -/
def dryViolations : List (Machine × Bool) :=
  (machines.flatMap fun m => bools.map fun w => (m, w)).filter fun (m, w) => !decide (dryRun m w = m)

/-! ## Bounded exhaustive checks (fail the build on a violation) -/

#eval exitViolations
#guard exitViolations.isEmpty

#eval rowViolations
#guard rowViolations.isEmpty

#eval statusViolations
#guard statusViolations.isEmpty

#eval exitOfViolations
#guard exitOfViolations.isEmpty

#eval journalViolations.map appliedIds
#guard journalViolations.isEmpty

#eval mergeViolations.map fun (m, e) => (appliedIds m, appliedIds e)
#guard mergeViolations.isEmpty

-- The datadog merge keeps the command's two rows and adds the codex and pi rows.
#guard (appliedKeys (mergeApplied datadogCommand datadogRender)).length == 4
#guard (mergeApplied datadogCommand datadogRender).map (·.agent) == [0, 0, 1, 2]

#eval dryViolations.length
#guard dryViolations.isEmpty

/-! ## Reach checks (the searches above really reach these states) -/

-- A partial run with one applied row and one failed row.
#guard (partialRun.any fun r => r.state == .applied) && (partialRun.any fun r => r.state == .failed)
-- That run's journal holds the applied row's ID only.
#guard (journalOf partialRun) == [0]
-- A conflict over a run that applied something still exits 3.
#guard (statusOf true (!(appliedIds partialRun).isEmpty)) == .conflict
#guard exitOf true (!(appliedIds partialRun).isEmpty) (journalOf partialRun).length == 3
-- No applied row at all: no_change with an empty journal.
#guard (appliedIds []).isEmpty && (statusOf false false) == .noChange
-- A dry run from a clean device: journal still empty, native state unchanged.
#guard (dryRun { native := false, journal := 0 } true) == { native := false, journal := 0 }
#guard (dryRun { native := false, journal := 0 } true).journal == 0
-- A real step is not the identity: it writes the native state and appends a journal event.
#guard machines.all fun m => (applyStep m true).journal == m.journal + 1
#guard machines.all fun m => (applyStep m true) != m
-- The search bounds: statuses × needsYou × plannedExit, 8 row inputs, 6 machine states.
#guard outcomes.length == 30
#guard rowInputs.length == 8
#guard machines.length == 6

/-! ## Theorems -/

theorem exitCode_conflict (o : Outcome) (h : o.status = .conflict) : exitCode o = 3 := by
  simp [exitCode, h]

theorem exitCode_refused (o : Outcome) (h : o.status = .refused) : exitCode o = 2 := by
  simp [exitCode, h]

/-- `Result.plannedExit` admits 0, 1 and 2 (`output.ts:76`); `planned()` emits only
0 or 2 (`change.ts:301`). Under that production hypothesis a plan never exits 1 or 3. -/
theorem exitCode_planned (o : Outcome) (h : o.status = .planned)
    (h0 : o.plannedExit = 0 ∨ o.plannedExit = 2) :
    exitCode o = o.plannedExit ∧ exitCode o ≠ 1 ∧ exitCode o ≠ 3 := by
  have h1 : exitCode o = o.plannedExit := by simp [exitCode, h]
  rcases h0 with h0 | h0 <;> rw [h1, h0] <;> decide

theorem exitCode_done (o : Outcome) (h : o.status = .applied ∨ o.status = .noChange) :
    exitCode o = (if o.needsYou > 0 then 1 else 0) ∧ (o.needsYou = 0 → exitCode o = 0) := by
  have h1 : exitCode o = (if o.needsYou > 0 then 1 else 0) := by
    rcases h with hs | hs <;> simp [exitCode, hs, doneExit]
  refine ⟨h1, fun hz => ?_⟩
  rw [h1, hz]
  simp

theorem render_applied (before wanted : Bool) (h : before ≠ wanted) :
    (renderRow before wanted true).state = .applied ∧
    (renderRow before wanted true).nativeAfter = wanted ∧
    (renderRow before wanted true).ok = true ∧
    (renderRow before wanted true).attempted = true := by
  simp [renderRow, h]

theorem render_unchanged (before wanted : Bool) (h : before = wanted) :
    (renderRow before wanted true).state = .unchanged ∧
    (renderRow before wanted true).nativeAfter = (renderRow before wanted true).nativeBefore := by
  subst h
  simp [renderRow]

theorem render_failed_truthful (before wanted : Bool) :
    (renderRow before wanted false).state = .failed ∧
    (renderRow before wanted false).nativeAfter = (renderRow before wanted false).nativeBefore := by
  simp [renderRow]

theorem journal_matches_applied (rows : List Row) : journalOf rows = appliedIds rows := rfl

/-- L8: the journal holds one entry per applied row, in order, and only those. -/
theorem journal_once (rows : List Row) :
    journalOf rows = appliedIds rows ∧
    (journalOf rows).length = appliedCount rows ∧
    (∀ r ∈ rows, r.state = .applied → r.itemId ∈ journalOf rows) ∧
    (∀ id, id ∈ journalOf rows → ∃ r, r ∈ rows ∧ r.state = .applied ∧ r.itemId = id) := by
  refine ⟨rfl, by simp [journalOf, appliedCount], ?_, ?_⟩
  · intro r hr hs
    simp only [journalOf, List.mem_map, List.mem_filter]
    exact ⟨r, ⟨hr, by simp [hs]⟩, rfl⟩
  · intro id hid
    simp only [journalOf, List.mem_map, List.mem_filter] at hid
    obtain ⟨r, ⟨hr, hs⟩, hid⟩ := hid
    exact ⟨r, hr, by simpa using hs, hid⟩

/-- A composed run journals its parts in order. -/
theorem journal_append (a b : List Row) : journalOf (a ++ b) = journalOf a ++ journalOf b := by
  simp [journalOf, List.filter_append, List.map_append]

theorem merge_retains_applied (mine extra : List Row) :
    ∀ r ∈ mine, r.state = .applied → r ∈ mergeApplied mine extra := by
  intro r hr _
  exact List.mem_append_left _ hr

/-- Filtering by a stronger predicate, `q` and `p`, keeps a sublist of filtering by `q`. -/
private theorem filter_and_sublist {α : Type} (q p : α → Bool) (l : List α) :
    (l.filter (fun a => q a && p a)).Sublist (l.filter q) := by
  induction l with
  | nil => simp
  | cons a t ih =>
    rw [List.filter_cons, List.filter_cons]
    cases hq : q a with
    | false =>
      simp
      first | exact ih | exact List.Sublist.cons _ ih
    | true =>
      cases hp : p a with
      | false =>
        simp
        first | exact ih | exact List.Sublist.cons _ ih
      | true =>
        simp
        first | exact ih | exact List.Sublist.cons_cons a ih

/-- Dropping rows keeps a sublist of the applied IDs, in order. -/
theorem appliedIds_filter_sublist (p : Row → Bool) (l : List Row) :
    (appliedIds (l.filter p)).Sublist (appliedIds l) := by
  simp only [appliedIds]
  rw [List.filter_filter]
  exact List.Sublist.map (fun r => r.itemId) (filter_and_sublist (fun r => r.state = .applied) p l)

/-- Dropping rows keeps a sublist of the applied keys, in order. -/
theorem appliedKeys_filter_sublist (p : Row → Bool) (l : List Row) :
    (appliedKeys (l.filter p)).Sublist (appliedKeys l) := by
  simp only [appliedKeys]
  rw [List.filter_filter]
  exact List.Sublist.map Row.key (filter_and_sublist (fun r => r.state = .applied) p l)

/-- L10: merging adds no repeated applied key when neither input repeats one. A
real item command emits a `policy` and a `config` row for one item, so the keys
differ by layer while the item IDs repeat. -/
theorem merge_no_duplicate (mine extra : List Row)
    (hm : (appliedKeys mine).Nodup) (he : (appliedKeys extra).Nodup) :
    (appliedKeys (mergeApplied mine extra)).Nodup := by
  have h1 : appliedKeys (mergeApplied mine extra) =
      appliedKeys mine ++ appliedKeys (extra.filter fun e => decide (e.state = .applied ∧ e.key ∉ appliedKeys mine)) := by
    simp [mergeApplied, appliedKeys, List.filter_append, List.map_append]
  have hsub : (appliedKeys (extra.filter fun e => decide (e.state = .applied ∧ e.key ∉ appliedKeys mine))).Sublist
      (appliedKeys extra) := appliedKeys_filter_sublist _ extra
  rw [h1, List.nodup_append]
  refine ⟨hm, hsub.nodup he, ?_⟩
  intro k hk k' hk' heq
  subst heq
  simp only [appliedKeys, List.mem_map, List.mem_filter, decide_eq_true_eq] at hk'
  obtain ⟨r, hr, hrk⟩ := hk'
  have h2 := of_decide_eq_true hr.1.2
  exact h2.2 (hrk ▸ hk)

theorem status_conflict_wins (anyApplied : Bool) :
    statusOf true anyApplied = .conflict := by
  simp [statusOf]

theorem exit_conflict_agrees (anyApplied : Bool) (needs : Nat) :
    exitOf true anyApplied needs = 3 := by
  simp [exitOf, exitCode, statusOf]

theorem exitOf_agrees (conflict anyApplied : Bool) (needs : Nat) :
    exitOf conflict anyApplied needs = exitCode { status := statusOf conflict anyApplied, needsYou := needs, plannedExit := 2 } := rfl

/-- L13: a dry run leaves the native state and the journal untouched. -/
theorem dry_run_identity (m : Machine) (wanted : Bool) : dryRun m wanted = m := rfl

theorem dry_run_journal (m : Machine) (wanted : Bool) : (dryRun m wanted).journal = m.journal := rfl

/-- A real step is not the identity: it writes the wanted state and appends an event. -/
theorem applyStep_writes (m : Machine) (wanted : Bool) :
    (applyStep m wanted).journal = m.journal + 1 := rfl

/-- Status name for the vector table. -/
def statusName : Status → String
  | .applied => "applied"
  | .planned => "planned"
  | .noChange => "no_change"
  | .refused => "refused"
  | .conflict => "conflict"

/-- Row-state name for the vector table. -/
def rowStateName : RowState → String
  | .applied => "applied"
  | .unchanged => "unchanged"
  | .failed => "failed"

/-! ## Differential vectors -/

/-- Exit-code vectors: every status, needsYou 0/1/2, plannedExit 0/2, plus one
`plannedExit = 1` row showing the declared type admits 1. -/
def exitVectors : List Outcome :=
  [{ status := .applied, needsYou := 0, plannedExit := 2 },
   { status := .applied, needsYou := 1, plannedExit := 0 },
   { status := .applied, needsYou := 2, plannedExit := 2 },
   { status := .noChange, needsYou := 0, plannedExit := 0 },
   { status := .noChange, needsYou := 1, plannedExit := 2 },
   { status := .noChange, needsYou := 2, plannedExit := 0 },
   { status := .planned, needsYou := 0, plannedExit := 0 },
   { status := .planned, needsYou := 1, plannedExit := 2 },
   { status := .planned, needsYou := 2, plannedExit := 0 },
   { status := .refused, needsYou := 0, plannedExit := 2 },
   { status := .refused, needsYou := 2, plannedExit := 0 },
   { status := .conflict, needsYou := 0, plannedExit := 0 },
   { status := .conflict, needsYou := 1, plannedExit := 2 },
   { status := .planned, needsYou := 0, plannedExit := 1 }]

/-- Render vectors: applied both ways, unchanged both ways, failed both ways. -/
def renderVectors : List (Bool × Bool × Bool) :=
  [(false, true, true), (true, false, true), (false, false, true),
   (true, true, true), (false, true, false), (true, true, false)]

#eval do
  for o in exitVectors do
    IO.println s!"VECTOR exitCode status={statusName o.status} needsYou={o.needsYou} plannedExit={o.plannedExit} => {exitCode o}"

#eval do
  for (b, w, ok) in renderVectors do
    let r := renderRow b w ok
    IO.println s!"VECTOR renderRow before={b} wanted={w} ok={ok} => state={rowStateName r.state} before={r.nativeBefore} after={r.nativeAfter} ok={r.ok} attempted={r.attempted}"

end OutcomeAlgebra
