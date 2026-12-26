/-
Model of enplace's entry membership and of its two skill-placement strategies.

Source files and line ranges followed:

- `src/policy/types.ts:9-24` `Axis`, `Rect`, `Reach`: an axis is omitted or `"all"`, a list, or
  `{ in?, except }` with `in` missing meaning every member; a reach is a list of rectangles (the
  `on` flag records only how the entry is written).
- `src/policy/parse.ts:599-643` `readAxis`, `readRect`, `readReach`: an omitted `agents` or `repos`
  key is every member, `on = [...]` lists rectangles, and a bare repo token must be a `[groups]` key.
- `src/policy/parse.ts:362-367` a retired skill gets the `everywhere()` reach and its retirement.
- `src/policy/parse.ts:430-441` `[plugins]` entries; `parse.ts:501-510` a source's reach, `pick`
  and `exclude`.
- `src/policy/parse.ts:416-428` `[hook.*]` entries: a hook reach whose `repos` axis names anything
  but `"user"` is refused (`userOnlyViolation`, `parse.ts:538-539`); an omitted `repos` is accepted.
- `src/policy/reach.ts:7-8` `everywhere`, `nowhere`; `reach.ts:233-247` `scopeHolds`, `axisHolds`,
  `reaches`: a cell is in a reach when some rectangle's agents axis holds the agent and its repos
  axis holds the scope. `"user"` holds only user scope, a `[groups]` key holds what any member
  holds, and any other token is a repo pattern that never holds user scope.
- `src/policy/resolve.ts:75-103` `sourcesOf`, `sourceReaches`, `explain`: a retired skill is
  invisible; a hook is invisible in every repo scope (`resolve.ts:90`); otherwise an item is visible
  where its own entry reaches, and a skill also where a
  source that picks it, does not exclude it and reaches the cell delivers it. An item with no
  entry is unmanaged, and an unmanaged plugin is `observed`.
- `src/policy/resolve.ts:129-146` `effective`: a managed plugin is `on` where its entry reaches and
  `off` everywhere else; an observed plugin is neither; a visible hook is listed under `hooks` (`:142`).
- `src/policy/resolve.ts:112-119` `repoChoice`: for a repo that ships a skill in tracked files, `subscribe` where
  the entry's `repo_copy` reach holds the cell, otherwise `override` where the entry makes the skill
  visible and `disable` where it does not; no choice for a skill with no entry or a retired skill. Section 11 takes the
  `repo_copy` reach as its own argument, so the `Policy` structure above is unchanged. Section 12 takes a
  hook's reach the same way.
- `src/commands/sources.ts:179` `source off` writes the `nowhere()` reach.
- `src/render/links.ts:348-399` the two placement strategies: an agent with a per-checkout hide
  lever (`registry[a].skillHide`) keeps its whole user-scope placement and hides the excess copy in
  each discovered checkout (`links.ts:370-375`: the lever is written only there, so a repo the device
  never discovered keeps the user placement, reported as `reach_gap`); an agent without one is demoted
  out of user scope for every item that at least one
  discovered checkout resolves invisible, then re-placed per checkout. The shared family-root guard
  is at `links.ts:479-490`.
- `src/render/links.ts:491-506` the user-scope fallback: when the shared family root refuses an
  item and the agent has a skill lever whose user settings can be written, the item is linked into
  the agent's user-scope folder, and `links.ts:819` records the link.
  `src/render/overrides.ts:163-177` writes a user-scope "off" for every recorded fallback link,
  `overrides.ts:224-228` a checkout "on" where the checkout resolves it, and `overrides.ts:291-302`
  and `:522` write each entry's value. Claude merges `skillOverrides` per name, the checkout's value over the
  user's, and an "off" hides every copy of the name.

Assumptions, i.e. the places where the model is smaller than the code:

1. Two agents, two repos plus user scope, two skills, two plugins, one `[groups]` key and at most
   the sources a policy lists. Agent tokens are compared by equality, as `reaches` does.
2. A repo token is `"user"`, one literal identity, `*`, or a `[groups]` key. `repoMatches`
   (`src/identity.ts:49-59`) normalizes and compares a literal, which the model writes as `r == q`;
   a glob other than `*` is not modelled. A group member is not itself looked up as a group, as in
   `scopeHolds({}, ...)`.
3. The edits `give`, `deny`, `only` and `fmt` (`reach.ts:161-231`, `:307`) are outside the model: it takes
   an entry as written and proves what membership it means, not that an edit writes the reach a
   command asked for.
4. A source's `skills` is its `pick` (or the skills its pinned tree lists); `null` (unknown) is a
   source that picks nothing. `mcp:` entries resolve as a plugin entry does, without `observed`.
5. Demotion runs with `scope = "all"`, so it sees every discovered checkout (`links.ts:382`). The
   `--here` path, which skips demotion, is not modelled, and a demoting agent has a project skill
   root, so `links.ts:387` takes the `placed` branch instead of the `cannot_enforce` bail-out.
6. `repoChoice` is modelled for library skills only. A skill or server only repos ship (`repoOnly`) is
   `subscribe` inside its reach and `disable` outside it, which the model does not cover; nor does it
   model `ships`, which the caller decides from the checkout.
7. `checkoutOn` has one source, the recorded fallback links. The owned "on" the lever holds over a
   committed "off" (`overrides.ts:303-320`) and its `tracked_settings` ask are not modelled. Nor are
   `skillsFor`'s removals of plugin-delivered, subscribed and repo-only skills (`links.ts:266-275`),
   `namedElsewhere`, or the demoted strategy's view in a checkout outside `cs`.
-/

namespace PolicyResolution

/-! ## 1. The small universe -/

inductive Agent
  | a0
  | a1
  deriving DecidableEq, Repr, BEq

inductive Repo
  | r0
  | r1
  deriving DecidableEq, Repr, BEq

/-- A resolution scope: `user` is the `repo = null` column of `explain`, `repo r` a checkout. -/
inductive Scope
  | user
  | repo (r : Repo)
  deriving DecidableEq, Repr, BEq

/-- A `[groups]` key. -/
inductive Grp
  | g0
  deriving DecidableEq, Repr, BEq

/-- A scope token that is not a group key: `"user"`, a literal repo identity, or the glob `*`. -/
inductive Base
  | user
  | named (r : Repo)
  | star
  deriving DecidableEq, Repr, BEq

/-- A scope token as an entry writes it. -/
inductive Tok
  | base (b : Base)
  | group (g : Grp)
  deriving DecidableEq, Repr, BEq

inductive Item
  | itA
  | itB
  deriving DecidableEq, Repr, BEq

inductive Plugin
  | pA
  | pB
  deriving DecidableEq, Repr, BEq

/-- `Axis` of `types.ts:9-12`: omitted or `"all"`, a list, or `{ in?, except }` (`none` for a missing `in`). -/
inductive Axis (α : Type)
  | all
  | list (xs : List α)
  | except (inn : Option (List α)) (ex : List α)
  deriving DecidableEq, Repr

structure Rect where
  agents : Axis Agent
  repos : Axis Tok
  deriving DecidableEq, Repr

/-- `Reach.rects`; the `on` flag only says how the entry is written, so membership ignores it. -/
abbrev Reach := List Rect

abbrev Groups := Grp → List Base

def allAgents : List Agent := [.a0, .a1]
def allRepos : List Repo := [.r0, .r1]
def allScopes : List Scope := [.user, .repo .r0, .repo .r1]
def allItems : List Item := [.itA, .itB]

/-! ## 2. Membership, transcribed from `reach.ts` -/

/-- `scopeHolds` (`reach.ts:233-237`) for a token that is not a group key: `"user"` holds only user
scope, and a repo pattern holds no user scope (`repo !== null && repoMatches(...)`). -/
def baseHolds (b : Base) (s : Scope) : Bool :=
  match b, s with
  | .user, .user => true
  | .user, .repo _ => false
  | .named _, .user => false
  | .named r, .repo q => r == q
  | .star, .user => false
  | .star, .repo _ => true

/-- `scopeHolds` with the policy's groups: a group key holds what any of its members holds. -/
def tokHolds (G : Groups) (t : Tok) (s : Scope) : Bool :=
  match t with
  | .base b => baseHolds b s
  | .group g => (G g).any fun b => baseHolds b s

/-- `axisHolds` (`reach.ts:239-243`). -/
def Axis.holds {α : Type} (ax : Axis α) (m : α → Bool) : Bool :=
  match ax with
  | .all => true
  | .list xs => xs.any m
  | .except inn ex =>
    (match inn with
     | none => true
     | some xs => xs.any m) && !(ex.any m)

def rectHolds (G : Groups) (r : Rect) (a : Agent) (s : Scope) : Bool :=
  r.agents.holds (fun t => t == a) && r.repos.holds (fun t => tokHolds G t s)

/-- `reaches` (`reach.ts:245-247`): some rectangle holds both the agent and the scope. -/
def reaches (G : Groups) (rs : Reach) (a : Agent) (s : Scope) : Bool :=
  rs.any fun r => rectHolds G r a s

/-- `everywhere()` and `nowhere()` of `reach.ts:7-8`. -/
def everywhere : Reach := [⟨.all, .all⟩]
def nowhere : Reach := [⟨.list [], .all⟩]

/-! ## 3. Entries and `explain` -/

/-- A set over the model's whole item universe, as a characteristic function. -/
abbrev ItemSet := Item → Bool

def ItemSet.agree (s t : ItemSet) : Bool := allItems.all fun i => s i == t i

/-- A `[sources.<alias>]` entry: the skills it picks, those its `exclude` leaves out, and its reach. -/
structure Source where
  members : ItemSet
  exclude : ItemSet
  reach : Reach

structure Policy where
  groups : Groups
  /-- `p.reach["skill:<name>"]`; `none` is a skill with no entry. -/
  own : Item → Option Reach
  /-- `lifecycle = "retired"`. -/
  retired : ItemSet
  sources : List Source
  /-- `p.reach["plugin:<name>"]`. -/
  plugins : Plugin → Option Reach

/-- The skill's own entry reaches the cell (`resolve.ts:91`). -/
def ownHolds (p : Policy) (i : Item) (a : Agent) (s : Scope) : Bool :=
  match p.own i with
  | none => false
  | some rs => reaches p.groups rs a s

/-- `sourceReaches` for some source in `sourcesOf` (`resolve.ts:75-82, 92-94`). -/
def viaSource (p : Policy) (i : Item) (a : Agent) (s : Scope) : Bool :=
  p.sources.any fun src => src.members i && !src.exclude i && reaches p.groups src.reach a s

/-- `explain(p, "skill:<i>", a, s).visible` (`resolve.ts:84-103`). -/
def explain (p : Policy) (i : Item) (a : Agent) (s : Scope) : Bool :=
  if p.retired i then false else ownHolds p i a s || viaSource p i a s

inductive PluginState
  | on
  | off
  | observed
  deriving DecidableEq, Repr, BEq

/-- A plugin's cell in `effective` (`resolve.ts:137-138`): no entry is `observed`, otherwise `on` where
the entry reaches and `off` everywhere else. -/
def pluginState (p : Policy) (x : Plugin) (a : Agent) (s : Scope) : PluginState :=
  match p.plugins x with
  | none => .observed
  | some rs => if reaches p.groups rs a s then .on else .off

/-- `effective(p, a, repo).skills` (`resolve.ts:129-146`) at one item. -/
def resolved (p : Policy) (a : Agent) (s : Scope) : ItemSet := fun i => explain p i a s

def userResolved (p : Policy) (a : Agent) : ItemSet := resolved p a .user

def repoResolved (p : Policy) (a : Agent) (c : Repo) : ItemSet := resolved p a (.repo c)

/-! ## 4. The two placement strategies -/

/-- `links.ts:378-386`: an agent without a hide lever drops from its user-scope placement every
item that at least one discovered checkout resolves invisible. The code accumulates `hidden`
over every checkout, so the dropped set is `userResolved \ ⋂_c repoResolved c`. -/
def demoted (p : Policy) (a : Agent) (cs : List Repo) : ItemSet :=
  fun i => userResolved p a i && !(cs.all fun c => repoResolved p a c i)

/-- `links.ts:398`: `placed[a] = userSkills[a].filter(s => !hidden.has(s))`. -/
def placed (p : Policy) (a : Agent) (cs : List Repo) : ItemSet :=
  fun i => userResolved p a i && !(demoted p a cs i)

/-- The per-checkout entries of the `skillHide` lever are the items the agent sees at user scope and
not in this checkout. -/
def hideLever (p : Policy) (a : Agent) (c : Repo) : ItemSet :=
  fun i => userResolved p a i && !(repoResolved p a c i)

/-- Demotion: the user placement keeps `placed`, and each checkout links `repoSkills \ placed`, so the
agent's native view in `c` is `placed ∪ (repoResolved c \ placed)`. -/
def nativeDemoted (p : Policy) (a : Agent) (cs : List Repo) (c : Repo) : ItemSet :=
  fun i => placed p a cs i || (repoResolved p a c i && !(placed p a cs i))

/-- `c` is one of the discovered checkouts `cs`. Core has no `Decidable (c ∈ cs)` instance for the
derived `BEq`, so the test is spelled out. -/
def discovered (cs : List Repo) (c : Repo) : Bool := cs.any fun d => decide (d = c)

/-- The lever strategy keeps the whole user placement and hides the excess copy per discovered
checkout: `(userResolved ∪ repoResolved c) \ hideLever c`. The lever and the checkout's own links are
written only in the checkouts the device discovered (`links.ts:370-375`, `:529`), so in any other
checkout the agent loads its user placement as it is. -/
def nativeLever (p : Policy) (a : Agent) (cs : List Repo) (c : Repo) : ItemSet :=
  fun i =>
    if discovered cs c then (userResolved p a i || repoResolved p a c i) && !(hideLever p a c i)
    else userResolved p a i

/-! ## 5. The shared family-root guard (`links.ts:479-490`) -/

/-- The readers of one family root, the per-checkout links placed for them, and the skills each
reader already links at user scope. -/
structure Placement where
  /-- `sets[b]` contains the item: the checkout places it for `b`. -/
  sets : Agent → Item → Bool
  /-- `atUser[b]` contains the item: `b` already has it placed at user scope. -/
  atUser : Agent → Item → Bool

/-- Decidable membership on `List Agent`; core has no `Decidable (a ∈ l)` instance. -/
def memAgent : List Agent → Agent → Bool
  | [], _ => false
  | .a0 :: _, .a0 => true
  | .a0 :: bs, .a1 => memAgent bs .a1
  | .a1 :: bs, .a0 => memAgent bs .a0
  | .a1 :: _, .a1 => true

private theorem memAgent_eq_true_iff (l : List Agent) (a : Agent) : memAgent l a = true ↔ a ∈ l := by
  induction l with
  | nil => simp [memAgent]
  | cons x xs ih =>
    cases x <;> cases a <;> simp [memAgent, ih]

/-- `decide`-based item equality, used where a proof has to reduce the test. -/
def itemEq (a b : Item) : Bool := decide (a = b)

/-- `seers` of `links.ts:480`: the readers this checkout places the item for. -/
def seers (rd : List Agent) (pl : Placement) (i : Item) : List Agent :=
  rd.filter fun b => pl.sets b i

/-- The two branches of `links.ts:481` and `links.ts:487` that write a link into a family root read by
`rd`: every reader is a seer, or at least one reader is a seer and every other reader already links
the item at user scope. -/
def familyGuard (rd : List Agent) (pl : Placement) (i : Item) : Bool :=
  decide (seers rd pl i = rd) ||
    (!(seers rd pl i).isEmpty &&
      rd.all fun b => memAgent (seers rd pl i) b || pl.atUser b i)

/-! ## 5b. The user-scope fallback (`links.ts:491-506`, `overrides.ts:163-177, 224-228`) -/

/-- `soloAtUser`: the user-scope "off" entries, the recorded fallback links. -/
def userOff (_p : Policy) (_a : Agent) (linked : ItemSet) : ItemSet :=
  fun i => linked i

/-- `shown` (`overrides.ts:224-228`): the checkout's "on" entries, those items the checkout resolves. -/
def checkoutOn (p : Policy) (a : Agent) (linked : ItemSet) (c : Repo) : ItemSet :=
  fun i => userOff p a linked i && repoResolved p a c i

/-- The merged override for one name: the checkout's entry wins over the user's, so a name is off
when the checkout says off, or when the user says off and the checkout does not say on. -/
def mergedOff (p : Policy) (a : Agent) (linked : ItemSet) (c : Repo) : ItemSet :=
  fun i => hideLever p a c i || (!checkoutOn p a linked c i && userOff p a linked i)

/-- What the lever agent loads in `c`: its whole user placement, the fallback links (`linked`) and the
checkout's own links (`proj`), minus every name the merged override turns off. -/
def nativeFallback (p : Policy) (a : Agent) (linked proj : ItemSet) (c : Repo) : ItemSet :=
  fun i => (userResolved p a i || linked i || proj i) && !mergedOff p a linked c i

/-! ## 6. A second transcription of membership, as cell lists

`reaches` asks each axis a yes/no question. The bounded search below compares it with the cells each
rectangle denotes, built by list operations: a list axis is the union of its tokens' cells and an
`except` axis is its `in` cells (or every cell) minus the cells of its exceptions. -/

def baseCells : Base → List Scope
  | .user => [.user]
  | .named r => [.repo r]
  | .star => [.repo .r0, .repo .r1]

def tokCells (G : Groups) : Tok → List Scope
  | .base b => baseCells b
  | .group g => (G g).flatMap baseCells

def axisCells {α β : Type} [BEq α] (univ : List α) (den : β → List α) : Axis β → List α
  | .all => univ
  | .list xs => xs.flatMap den
  | .except inn ex =>
    let from_ := match inn with
      | none => univ
      | some xs => xs.flatMap den
    from_.filter fun c => !((ex.flatMap den).contains c)

def rectCells (G : Groups) (r : Rect) : List (Agent × Scope) :=
  (axisCells allAgents (fun a => [a]) r.agents).flatMap fun a =>
    (axisCells allScopes (tokCells G) r.repos).map fun s => (a, s)

def reachCells (G : Groups) (rs : Reach) : List (Agent × Scope) := rs.flatMap (rectCells G)

/-! ## 7. The bounded exhaustive search -/

/-- Bit `k` of the mask `m`. -/
def bit (m k : Nat) : Bool := m / 2 ^ k % 2 == 1

def agentAxes : List (Axis Agent) :=
  [.all, .list [], .list [.a0], .list [.a0, .a1], .except none [.a1], .except (some [.a0, .a1]) [.a0]]

def repoAxes : List (Axis Tok) :=
  [.all, .list [], .list [.base .user], .list [.base (.named .r0)], .list [.base .star],
   .list [.group .g0], .list [.base .user, .base (.named .r1)], .except none [.base (.named .r0)],
   .except none [.base .user], .except (some [.base .star]) [.base (.named .r1)],
   .except none [.group .g0]]

def allRects : List Rect := agentAxes.flatMap fun ag => repoAxes.map fun rp => ⟨ag, rp⟩

/-- Every reach of zero to two distinct rectangles. -/
def reachesUpTo2 : List Reach :=
  [] :: (allRects.map fun r => [r]) ++
    (allRects.zipIdx.flatMap fun (r, k) => (allRects.drop (k + 1)).map fun q => [r, q])

/-- The `[groups]` tables the search tries for `g0`. -/
def groupTables : List Groups :=
  [[], [.user], [.named .r0], [.user, .named .r1], [.star]].map fun ms => fun _ => ms

/-- Group tables, reaches, agents and scopes where `reaches` disagrees with the cell lists. -/
def badReach : List (Nat × Reach × Agent × Scope) :=
  (groupTables.zipIdx).flatMap fun (G, gk) =>
    reachesUpTo2.flatMap fun rs =>
      allAgents.flatMap fun a =>
        allScopes.filterMap fun s =>
          if reaches G rs a s == (reachCells G rs).contains (a, s) then none else some (gk, rs, a, s)

/-- A small family of reaches for the policy-level searches. -/
def someReaches : List Reach :=
  [[], everywhere, nowhere, [⟨.list [.a0], .list [.base .user]⟩], [⟨.all, .list [.base (.named .r0)]⟩],
   [⟨.except none [.a1], .except none [.base (.named .r1)]⟩],
   [⟨.list [.a1], .list [.base .star]⟩, ⟨.list [.a0], .list [.group .g0]⟩]]

def g0User : Groups := fun _ => [.user, .named .r1]

def maskSet (m : Nat) : ItemSet := fun j => match j with
  | .itA => bit m 0
  | .itB => bit m 1

/-- Policies with an optional own entry for `itA`, a retirement mask and up to one source. -/
def somePolicies : List Policy :=
  ((none :: someReaches.map some).flatMap fun own =>
    (List.range 2).flatMap fun ret =>
      [none, some everywhere, some nowhere, some [⟨.list [.a0], .list [.base .user]⟩],
       some [⟨.list [.a1], .list [.base .star]⟩, ⟨.list [.a0], .list [.group .g0]⟩]].flatMap fun srcReach =>
        [1, 3].flatMap fun mm => [0, 1, 2].map fun em =>
          ({ groups := g0User,
             own := fun i => if i == .itA then own else none,
             retired := fun i => i == .itA && ret == 1,
             sources := (match srcReach with
               | none => []
               | some r => [⟨maskSet mm, maskSet em, r⟩]),
             plugins := fun x => if x == .pA then own else none } : Policy))

/-- `explain` against its specification over the cell lists: retired is off, and otherwise the cell
is in the own entry's cells or in the cells of a source that picks and does not exclude the item. -/
def badExplain : List (Nat × Item × Agent × Scope) :=
  somePolicies.zipIdx.flatMap fun (p, k) =>
    allItems.flatMap fun i => allAgents.flatMap fun a => allScopes.filterMap fun s =>
      let inOwn := match p.own i with
        | none => false
        | some rs => (reachCells p.groups rs).contains (a, s)
      let inSrc := p.sources.any fun src =>
        src.members i && !src.exclude i && (reachCells p.groups src.reach).contains (a, s)
      if explain p i a s == (!p.retired i && (inOwn || inSrc)) then none else some (k, i, a, s)

/-- Plugin cells against the cell lists: no entry is observed, on inside the entry, off outside it. -/
def badPlugin : List (Nat × Plugin × Agent × Scope) :=
  somePolicies.zipIdx.flatMap fun (p, k) =>
    [Plugin.pA, Plugin.pB].flatMap fun x => allAgents.flatMap fun a => allScopes.filterMap fun s =>
      let want := match p.plugins x with
        | none => PluginState.observed
        | some rs => if (reachCells p.groups rs).contains (a, s) then .on else .off
      if pluginState p x a s == want then none else some (k, x, a, s)

/-- Properties 4 and 5: every checkout, under either strategy, resolves the item exactly as its own
entries do. -/
def P4 (p : Policy) (a : Agent) (cs : List Repo) : Bool :=
  cs.all fun c => (nativeDemoted p a cs c).agree (repoResolved p a c)

def P5 (p : Policy) (a : Agent) (cs : List Repo) : Bool :=
  cs.all fun c => (nativeLever p a cs c).agree (repoResolved p a c)

def badPlacement : List (Nat × List Repo × Agent) :=
  somePolicies.zipIdx.flatMap fun (p, k) =>
    [[.r0], [.r1], [.r0, .r1]].flatMap fun cs =>
      allAgents.filterMap fun a => if P4 p a cs && P5 p a cs then none else some (k, cs, a)

/-- Property 6: the family-root guard implies its postcondition. -/
def P6 (rd : List Agent) (pl : Placement) (i : Item) : Bool :=
  !familyGuard rd pl i ||
    rd.all fun b => memAgent (seers rd pl i) b || pl.atUser b i

/-- Reader sets and placements that break property 6. `sm`/`um` are 4-bit masks over
`(a0, itA), (a0, itB), (a1, itA), (a1, itB)`. -/
def badFamily : List (List Agent × Nat × Nat × Item) :=
  [[.a0], [.a1], [.a0, .a1], []].flatMap fun rd =>
    (List.range 16).flatMap fun sm =>
      (List.range 16).flatMap fun um =>
        allItems.filterMap fun i =>
          let masks (m : Nat) : Agent → Item → Bool := fun b j =>
            match b, j with
            | .a0, .itA => bit m 0
            | .a0, .itB => bit m 1
            | .a1, .itA => bit m 2
            | .a1, .itB => bit m 3
          let pl : Placement := ⟨masks sm, masks um⟩
          if P6 rd pl i then none else some (rd, sm, um, i)

/-- Property 8: when the checkout's own links are items it resolves, and every item it resolves that
user scope does not give is linked in the checkout or by the fallback, the agent loads exactly what
the checkout resolves. -/
def P8 (p : Policy) (a : Agent) (linked proj : ItemSet) (c : Repo) : Bool :=
  !(allItems.all fun i => (!proj i || repoResolved p a c i) &&
      (!(repoResolved p a c i && !userResolved p a i) || proj i || linked i)) ||
    (nativeFallback p a linked proj c).agree (repoResolved p a c)

def badFallback : List (Nat × Agent × Repo × Nat × Nat) :=
  somePolicies.zipIdx.flatMap fun (p, k) =>
    allAgents.flatMap fun a => allRepos.flatMap fun c =>
      (List.range 4).flatMap fun lm => (List.range 4).filterMap fun pm =>
        if P8 p a (maskSet lm) (maskSet pm) c then none else some (k, a, c, lm, pm)

/-- The search reaches each case it is meant to: a cell in only one of two rectangles, an `except`
that removes a cell its `in` holds, a group key holding user scope, a skill delivered only by its
source, a managed plugin off, and a demoted user placement. -/
def reachCases : Bool :=
  (reachesUpTo2.any fun rs => rs.length == 2 &&
    allAgents.any fun a => allScopes.any fun s =>
      reaches g0User rs a s && (rs.filter fun r => rectHolds g0User r a s).length == 1) &&
  (allScopes.any fun s =>
    (Axis.except (some [Tok.base .star]) [.base (.named .r1)]).holds (fun t => tokHolds g0User t s) == false &&
      tokHolds g0User (.base .star) s) &&
  tokHolds g0User (.group .g0) .user &&
  (somePolicies.any fun p => allAgents.any fun a => allScopes.any fun s =>
    explain p .itA a s && !ownHolds p .itA a s) &&
  (somePolicies.any fun p => allAgents.any fun a => allScopes.any fun s =>
    pluginState p .pA a s == .off) &&
  (somePolicies.any fun p => allAgents.any fun a => demoted p a [.r0, .r1] .itA) &&
  -- A lever agent in a checkout the device never discovered loads something that checkout excludes.
  (somePolicies.any fun p => allAgents.any fun a =>
    !((nativeLever p a [.r0] .r1).agree (repoResolved p a .r1)))

#eval badReach.length
#guard badReach.isEmpty
#guard badExplain.isEmpty
#guard badPlugin.isEmpty
#guard badPlacement.isEmpty
#guard badFamily.isEmpty
#guard badFallback.isEmpty
#guard reachCases

/-! ## 8. The properties, for every policy -/

/-- Two `Bool`s are equal when both are `true` under the same conditions. -/
private theorem bool_eq_of_iff_true {x y : Bool} (h : (x = true) ↔ (y = true)) : x = y := by
  cases x <;> cases y <;> simp_all

/-- A cell is in a reach exactly when one of its rectangles holds it: membership is a union of
rectangles. -/
theorem reaches_iff (G : Groups) (rs : Reach) (a : Agent) (s : Scope) :
    reaches G rs a s = true ↔ ∃ r ∈ rs, rectHolds G r a s = true := by
  simp [reaches, List.any_eq_true]

/-- Adding a rectangle under `on` adds its cells and removes none. -/
theorem reaches_append (G : Groups) (rs ts : Reach) (a : Agent) (s : Scope) :
    reaches G (rs ++ ts) a s = (reaches G rs a s || reaches G ts a s) := by
  simp [reaches, List.any_append]

/-- The order of the rectangles does not matter. -/
theorem reaches_perm (G : Groups) (rs ts : Reach) (h : rs.Perm ts) (a : Agent) (s : Scope) :
    reaches G rs a s = reaches G ts a s := by
  apply bool_eq_of_iff_true
  simp only [reaches, List.any_eq_true]
  exact ⟨fun ⟨r, hr, hh⟩ => ⟨r, h.mem_iff.mp hr, hh⟩, fun ⟨r, hr, hh⟩ => ⟨r, h.mem_iff.mpr hr, hh⟩⟩

/-- A token named in `except` is out of the axis, whatever `in` holds. -/
theorem except_wins {α : Type} (inn : Option (List α)) (ex : List α) (m : α → Bool)
    (h : ∃ x ∈ ex, m x = true) :
    (Axis.except inn ex).holds m = false := by
  have : ex.any m = true := List.any_eq_true.mpr h
  simp [Axis.holds, this]

/-- An omitted or `"all"` repos axis holds every scope, user scope included. -/
theorem all_repos_every_scope (G : Groups) (s : Scope) :
    (Axis.all : Axis Tok).holds (fun t => tokHolds G t s) = true := rfl

/-- The token `"user"` holds user scope and no repo. -/
theorem user_token_only_user (G : Groups) (s : Scope) :
    tokHolds G (.base .user) s = true ↔ s = .user := by
  cases s <;> simp [tokHolds, baseHolds]

/-- A repo pattern, `*` included, never holds user scope. -/
theorem pattern_not_user (G : Groups) (b : Base) (hb : b ≠ .user) :
    tokHolds G (.base b) .user = false := by
  cases b <;> simp_all [tokHolds, baseHolds]

/-- A group key holds a scope exactly when one of its members does. -/
theorem group_token_iff (G : Groups) (g : Grp) (s : Scope) :
    tokHolds G (.group g) s = true ↔ ∃ b ∈ G g, baseHolds b s = true := by
  simp [tokHolds, List.any_eq_true]

/-- `nowhere()` holds no cell. -/
theorem nowhere_empty (G : Groups) (a : Agent) (s : Scope) : reaches G nowhere a s = false := by
  simp [reaches, nowhere, rectHolds, Axis.holds]

/-- `everywhere()` holds every cell. -/
theorem everywhere_full (G : Groups) (a : Agent) (s : Scope) : reaches G everywhere a s = true := by
  simp [reaches, everywhere, rectHolds, Axis.holds]

/-- A skill's own entry reaches the cell. -/
abbrev OwnReaches (p : Policy) (i : Item) (a : Agent) (s : Scope) : Prop :=
  ∃ rs, p.own i = some rs ∧ reaches p.groups rs a s = true

/-- A source that picks the skill and does not exclude it reaches the cell. -/
abbrev SourceDelivers (p : Policy) (i : Item) (a : Agent) (s : Scope) : Prop :=
  ∃ src ∈ p.sources, src.members i = true ∧ src.exclude i = false ∧ reaches p.groups src.reach a s = true

private theorem ownHolds_iff (p : Policy) (i : Item) (a : Agent) (s : Scope) :
    ownHolds p i a s = true ↔ OwnReaches p i a s := by
  unfold ownHolds OwnReaches
  cases h : p.own i <;> simp

private theorem viaSource_iff (p : Policy) (i : Item) (a : Agent) (s : Scope) :
    viaSource p i a s = true ↔ SourceDelivers p i a s := by
  simp [viaSource, List.any_eq_true, and_assoc]

/-- A skill is visible exactly when it is not retired and the cell is in its own entry's reach or in
the reach of a source that delivers it. -/
theorem visible_iff (p : Policy) (i : Item) (a : Agent) (s : Scope) :
    explain p i a s = true ↔
      p.retired i = false ∧ (OwnReaches p i a s ∨ SourceDelivers p i a s) := by
  rw [← ownHolds_iff, ← viaSource_iff]
  unfold explain
  cases p.retired i <;> simp

/-- A retired skill is never visible. -/
theorem retired_invisible (p : Policy) (i : Item) (a : Agent) (s : Scope)
    (h : p.retired i = true) :
    explain p i a s = false := by
  simp [explain, h]

/-- A skill with no entry that no source picks is invisible everywhere. -/
theorem unmanaged_invisible (p : Policy) (i : Item) (a : Agent) (s : Scope)
    (hown : p.own i = none) (hsrc : ∀ src ∈ p.sources, src.members i = false) :
    explain p i a s = false := by
  have h1 : ownHolds p i a s = false := by simp [ownHolds, hown]
  have h2 : viaSource p i a s = false := by
    apply bool_eq_of_iff_true
    rw [viaSource_iff]
    simp only [Bool.false_eq_true, iff_false]
    rintro ⟨src, hm, hmem, -, -⟩
    rw [hsrc src hm] at hmem
    cases hmem
  unfold explain
  rw [h1, h2]
  cases p.retired i <;> rfl

/-- A skill's visibility reads only its own entry, its retirement, the sources and the groups:
another item's entry never changes it. -/
theorem explain_local (p q : Policy) (i : Item) (a : Agent) (s : Scope)
    (hown : q.own i = p.own i) (hret : q.retired i = p.retired i)
    (hsrc : q.sources = p.sources) (hg : q.groups = p.groups) :
    explain q i a s = explain p i a s := by
  simp [explain, ownHolds, viaSource, hown, hret, hsrc, hg]

/-- A managed plugin is off for every agent and scope outside its entry. -/
theorem managed_plugin_off_outside (p : Policy) (x : Plugin) (rs : Reach) (a : Agent) (s : Scope)
    (he : p.plugins x = some rs) (hout : reaches p.groups rs a s = false) :
    pluginState p x a s = .off := by
  simp [pluginState, he, hout]

/-- A managed plugin is on for every agent and scope inside its entry. -/
theorem managed_plugin_on_inside (p : Policy) (x : Plugin) (rs : Reach) (a : Agent) (s : Scope)
    (he : p.plugins x = some rs) (hin : reaches p.groups rs a s = true) :
    pluginState p x a s = .on := by
  simp [pluginState, he, hin]

/-- A plugin with no entry is left as the agent has it, in every cell. -/
theorem unmanaged_plugin_observed (p : Policy) (x : Plugin) (a : Agent) (s : Scope)
    (he : p.plugins x = none) :
    pluginState p x a s = .observed := by
  simp [pluginState, he]

/-- `source off` writes `nowhere()`. -/
def sourceOff (src : Source) : Source := { src with reach := nowhere }

/-- Turning every source off leaves each skill exactly where its own entry reaches. -/
theorem source_off_leaves_own (p : Policy) (i : Item) (a : Agent) (s : Scope) :
    explain { p with sources := p.sources.map sourceOff } i a s =
      (!p.retired i && ownHolds p i a s) := by
  have hv : viaSource { p with sources := p.sources.map sourceOff } i a s = false := by
    simp [viaSource, sourceOff, nowhere_empty]
  have ho : ownHolds { p with sources := p.sources.map sourceOff } i a s = ownHolds p i a s := rfl
  unfold explain
  rw [hv, ho]
  cases p.retired i <;> simp

/-- A source member with no entry of its own is invisible everywhere once its sources are off. -/
theorem source_off_hides_members (p : Policy) (i : Item) (a : Agent) (s : Scope)
    (hown : p.own i = none) :
    explain { p with sources := p.sources.map sourceOff } i a s = false := by
  simp [explain, ownHolds, viaSource, sourceOff, nowhere_empty, hown]

/-- Add `j` to every source's `exclude`. -/
def excludeFrom (j : Item) (src : Source) : Source :=
  { src with exclude := fun k => src.exclude k || itemEq k j }

/-- Excluding a skill from its sources leaves every other skill as it was. -/
theorem exclude_leaves_siblings (p : Policy) (i j : Item) (a : Agent) (s : Scope) (hne : i ≠ j) :
    explain { p with sources := p.sources.map (excludeFrom j) } i a s = explain p i a s := by
  have hij : itemEq i j = false := by simp [itemEq, hne]
  simp [explain, ownHolds, viaSource, excludeFrom, hij, Function.comp_def]

/-- Excluding a skill from its sources leaves it only where its own entry reaches. -/
theorem exclude_leaves_own (p : Policy) (j : Item) (a : Agent) (s : Scope) :
    explain { p with sources := p.sources.map (excludeFrom j) } j a s =
      (!p.retired j && ownHolds p j a s) := by
  have hv : viaSource { p with sources := p.sources.map (excludeFrom j) } j a s = false := by
    simp [viaSource, excludeFrom, itemEq]
  have ho : ownHolds { p with sources := p.sources.map (excludeFrom j) } j a s = ownHolds p j a s := rfl
  unfold explain
  rw [hv, ho]
  cases p.retired j <;> simp

/-- With demotion, the agent's native visibility in every discovered checkout is exactly what
that checkout resolves. -/
theorem demoted_keeps_user_visible (p : Policy) (a : Agent) (cs : List Repo) (c : Repo)
    (hc : c ∈ cs) :
    nativeDemoted p a cs c = repoResolved p a c := by
  funext i
  have hall : (cs.all fun c' => repoResolved p a c' i) = true → repoResolved p a c i = true :=
    fun h => (List.all_eq_true.mp h) c hc
  simp only [nativeDemoted, placed, demoted]
  cases hU : userResolved p a i <;> cases hA : (cs.all fun c' => repoResolved p a c' i) <;>
    cases hR : repoResolved p a c i <;> simp_all

private theorem discovered_of_mem (cs : List Repo) (c : Repo) (hc : c ∈ cs) : discovered cs c = true :=
  List.any_eq_true.mpr ⟨c, hc, decide_eq_true rfl⟩

private theorem not_discovered_of_not_mem (cs : List Repo) (c : Repo) (hc : c ∉ cs) :
    discovered cs c = false := by
  cases h : discovered cs c with
  | false => rfl
  | true =>
    unfold discovered at h
    obtain ⟨d, hd, he⟩ := List.any_eq_true.mp h
    exact absurd (of_decide_eq_true he ▸ hd) hc

/-- With the per-checkout lever, the agent's native visibility in every discovered checkout is exactly
what that checkout resolves. -/
theorem lever_keeps_user_visible (p : Policy) (a : Agent) (cs : List Repo) (c : Repo)
    (hc : c ∈ cs) :
    nativeLever p a cs c = repoResolved p a c := by
  funext i
  simp only [nativeLever, hideLever, discovered_of_mem cs c hc, ite_true]
  cases hU : userResolved p a i <;> cases hR : repoResolved p a c i <;> simp_all

/-- In a checkout the device never discovered, a lever agent loads its user placement unchanged: no
lever hides a copy there and no checkout link is added (`links.ts:370-375`, the `reach_gap` note). -/
theorem lever_undiscovered_keeps_user_placement (p : Policy) (a : Agent) (cs : List Repo) (c : Repo)
    (hc : c ∉ cs) :
    nativeLever p a cs c = userResolved p a := by
  funext i
  simp [nativeLever, not_discovered_of_not_mem cs c hc]

/-- Both placement strategies compile to the same native visibility: the checkout's own
resolution. -/
theorem strategies_agree (p : Policy) (a : Agent) (cs : List Repo) (c : Repo) (hc : c ∈ cs) :
    nativeDemoted p a cs c = nativeLever p a cs c := by
  funext i
  have hall : (cs.all fun c' => repoResolved p a c' i) = true → repoResolved p a c i = true :=
    fun h => (List.all_eq_true.mp h) c hc
  simp only [nativeDemoted, placed, demoted, nativeLever, hideLever, discovered_of_mem cs c hc, ite_true]
  cases hU : userResolved p a i <;> cases hA : (cs.all fun c' => repoResolved p a c' i) <;>
    cases hR : repoResolved p a c i <;> simp_all

/-- A link written into a family root read by `rd` is safe: every reader either resolves the
item in this checkout or already links it at user scope. -/
theorem shared_root_safe (rd : List Agent) (pl : Placement) (i : Item)
    (h : familyGuard rd pl i = true) :
    ∀ b ∈ rd, b ∈ seers rd pl i ∨ pl.atUser b i = true := by
  unfold familyGuard at h
  rw [Bool.or_eq_true, Bool.and_eq_true] at h
  rcases h with hEq | ⟨-, hall⟩
  · have hseers : seers rd pl i = rd := decide_eq_true_iff.mp hEq
    intro b hb
    exact Or.inl (hseers.symm ▸ hb)
  · intro b hb
    have hb' := (List.all_eq_true.mp hall) b hb
    rw [Bool.or_eq_true] at hb'
    rcases hb' with hs | hu
    · exact Or.inl (memAgent_eq_true_iff _ _ |>.mp hs)
    · exact Or.inr hu

/-- The user-scope fallback compiles to what the checkout resolves. The user "off" hides a fallback link
where the checkout does not resolve the item; the checkout's "on" keeps it visible where it does, together
with any link of the same name the checkout has of its own, which the "off" would hide by name. -/
theorem fallback_keeps_user_visible (p : Policy) (a : Agent) (linked proj : ItemSet) (c : Repo)
    (hproj : ∀ i, proj i = true → repoResolved p a c i = true)
    (hcover : ∀ i, repoResolved p a c i = true → userResolved p a i = false →
      proj i = true ∨ linked i = true) :
    nativeFallback p a linked proj c = repoResolved p a c := by
  funext i
  have hp := hproj i
  have hc := hcover i
  simp only [nativeFallback, mergedOff, checkoutOn, userOff, hideLever]
  cases hU : userResolved p a i <;> cases hR : repoResolved p a c i <;>
    cases hL : linked i <;> cases hP : proj i <;> simp_all

/-! ## 9. Differential test vectors

Each `VECTOR` line is one JSON object: a policy in `enplace.toml` syntax, a cell, and the model's
state for the item there (`on`, `off`, or `observed` for a plugin with no entry).
`tests/policy/resolution-vectors.json` holds these lines, and `tests/policy/resolution-vectors.test.ts`
runs each through `parsePolicy`, `explain` and `effective`. -/

def repoId : Repo → String
  | .r0 => "github.com/o/r0"
  | .r1 => "github.com/o/r1"

def Agent.tag : Agent → String
  | .a0 => "a0"
  | .a1 => "a1"

def Item.tag : Item → String
  | .itA => "itA"
  | .itB => "itB"

def Plugin.tag : Plugin → String
  | .pA => "pA"
  | .pB => "pB"

def Base.tag : Base → String
  | .user => "user"
  | .named r => repoId r
  | .star => "*"

def Tok.tag : Tok → String
  | .base b => b.tag
  | .group .g0 => "g0"

def quoted (s : String) : String := "\"" ++ s ++ "\""

def tomlList (xs : List String) : String := "[" ++ ", ".intercalate (xs.map quoted) ++ "]"

/-- An axis as an entry key, or `none` when the key is left out. -/
def axisToml {α : Type} (tag : α → String) : Axis α → Option String
  | .all => none
  | .list xs => some (tomlList (xs.map tag))
  | .except none ex => some ("{ except = " ++ tomlList (ex.map tag) ++ " }")
  | .except (some xs) ex =>
    some ("{ in = " ++ tomlList (xs.map tag) ++ ", except = " ++ tomlList (ex.map tag) ++ " }")

def rectKeys (r : Rect) : List String :=
  (match axisToml Agent.tag r.agents with | none => [] | some v => ["agents = " ++ v]) ++
  (match axisToml Tok.tag r.repos with | none => [] | some v => ["repos = " ++ v])

/-- The reach keys of an entry: one rectangle as its own keys, otherwise `on = [...]`. -/
def reachKeys : Reach → List String
  | [r] => rectKeys r
  | rs => ["on = [" ++ ", ".intercalate (rs.map fun r => "{ " ++ ", ".intercalate (rectKeys r) ++ " }") ++ "]"]

def inlineTable (keys : List String) : String :=
  if keys.isEmpty then "{}" else "{ " ++ ", ".intercalate keys ++ " }"

def nl : String := "\n"

def policyToml (p : Policy) : String :=
  let groups := match p.groups .g0 with
    | [] => ""
    | ms => "[groups]" ++ nl ++ "g0 = " ++ tomlList (ms.map Base.tag) ++ nl
  let skillRow (i : Item) : String :=
    if p.retired i then i.tag ++ " = { lifecycle = \"retired\" }" ++ nl
    else match p.own i with
      | none => ""
      | some rs => i.tag ++ " = " ++ inlineTable (reachKeys rs) ++ nl
  let skillRows := String.join (allItems.map skillRow)
  let skills := if skillRows.isEmpty then "" else "[skills]" ++ nl ++ skillRows
  let pluginRow (x : Plugin) : String := match p.plugins x with
    | none => ""
    | some rs => x.tag ++ " = " ++ inlineTable (reachKeys rs) ++ nl
  let pluginRows := String.join ([Plugin.pA, Plugin.pB].map pluginRow)
  let plugins := if pluginRows.isEmpty then "" else "[plugins]" ++ nl ++ pluginRows
  let source (k : Nat) (src : Source) : String :=
    "[sources.s" ++ toString k ++ "]" ++ nl ++ "repo = \"file:///x\"" ++ nl ++
    "pin = \"" ++ String.join (List.replicate 40 "a") ++ "\"" ++ nl ++
    "pick = " ++ tomlList ((allItems.filter src.members).map Item.tag) ++ nl ++
    (match allItems.filter src.exclude with
     | [] => ""
     | ex => "exclude = " ++ tomlList (ex.map Item.tag) ++ nl) ++
    String.join ((reachKeys src.reach).map fun l => l ++ nl)
  groups ++ skills ++ plugins ++ String.join (p.sources.zipIdx.map fun (src, k) => source k src)

def jsonStr (s : String) : String :=
  "\"" ++ String.join (s.toList.map fun c =>
    if c == '"' then "\\\"" else if c == '\\' then "\\\\" else if c == '\n' then "\\n" else c.toString) ++ "\""

inductive Subject
  | skill (i : Item)
  | plugin (x : Plugin)

def Subject.tag : Subject → String
  | .skill i => "skill:" ++ i.tag
  | .plugin x => "plugin:" ++ x.tag

def Scope.json : Scope → String
  | .user => "null"
  | .repo r => quoted (repoId r)

def PluginState.tag : PluginState → String
  | .on => "on"
  | .off => "off"
  | .observed => "observed"

def stateOf (p : Policy) (x : Subject) (a : Agent) (s : Scope) : PluginState :=
  match x with
  | .skill i => if explain p i a s then .on else .off
  | .plugin y => pluginState p y a s

structure Vector where
  name : String
  policy : Policy
  subject : Subject
  agent : Agent
  scope : Scope
  expected : PluginState

def base : Policy :=
  { groups := fun _ => [], own := fun _ => none, retired := fun _ => false, sources := [],
    plugins := fun _ => none }

def ownA (rs : Reach) : Policy := { base with own := fun i => if i == .itA then some rs else none }

def rect (ag : Axis Agent) (rp : Axis Tok) : Rect := ⟨ag, rp⟩

def r0 : Tok := .base (.named .r0)
def r1 : Tok := .base (.named .r1)
def userTok : Tok := .base .user
def star : Tok := .base .star

def a0Only : Reach := [rect (.list [.a0]) .all]
def a0InR0 : Reach := [rect (.list [.a0]) (.list [r0])]

def srcAB (rs : Reach) (ex : ItemSet := fun _ => false) : Source := ⟨fun _ => true, ex, rs⟩

def vectors : List Vector := [
  ⟨"entry-agent-listed", ownA a0Only, .skill .itA, .a0, .user, .on⟩,
  ⟨"entry-agent-not-listed", ownA a0Only, .skill .itA, .a1, .user, .off⟩,
  ⟨"no-entry", base, .skill .itA, .a0, .user, .off⟩,
  ⟨"omitted-repos-user-scope", ownA a0Only, .skill .itA, .a0, .user, .on⟩,
  ⟨"omitted-repos-any-repo", ownA [rect (.list [.a1]) .all], .skill .itA, .a1, .repo .r1, .on⟩,
  ⟨"repo-listed", ownA a0InR0, .skill .itA, .a0, .repo .r0, .on⟩,
  ⟨"repo-not-listed", ownA a0InR0, .skill .itA, .a0, .repo .r1, .off⟩,
  ⟨"repo-list-misses-user-scope", ownA a0InR0, .skill .itA, .a0, .user, .off⟩,
  ⟨"user-token-user-scope", ownA [rect .all (.list [userTok])], .skill .itA, .a1, .user, .on⟩,
  ⟨"user-token-not-a-repo", ownA [rect .all (.list [userTok])], .skill .itA, .a1, .repo .r0, .off⟩,
  ⟨"star-every-repo", ownA [rect .all (.list [star])], .skill .itA, .a0, .repo .r1, .on⟩,
  ⟨"star-not-user-scope", ownA [rect .all (.list [star])], .skill .itA, .a0, .user, .off⟩,
  ⟨"except-repo-excluded", ownA [rect .all (.except none [r0])], .skill .itA, .a0, .repo .r0, .off⟩,
  ⟨"except-keeps-user-scope", ownA [rect .all (.except none [r0])], .skill .itA, .a0, .user, .on⟩,
  ⟨"except-agent", ownA [rect (.except none [.a1]) .all], .skill .itA, .a1, .repo .r0, .off⟩,
  ⟨"in-except", ownA [rect .all (.except (some [star]) [r1])], .skill .itA, .a0, .repo .r0, .on⟩,
  ⟨"in-except-excluded", ownA [rect .all (.except (some [star]) [r1])], .skill .itA, .a0, .repo .r1, .off⟩,
  ⟨"group-member", { ownA [rect .all (.list [.group .g0])] with groups := fun _ => [.user, .named .r1] },
    .skill .itA, .a0, .repo .r1, .on⟩,
  ⟨"group-user-member", { ownA [rect .all (.list [.group .g0])] with groups := fun _ => [.user, .named .r1] },
    .skill .itA, .a0, .user, .on⟩,
  ⟨"group-non-member", { ownA [rect .all (.list [.group .g0])] with groups := fun _ => [.user, .named .r1] },
    .skill .itA, .a0, .repo .r0, .off⟩,
  ⟨"on-second-rectangle", ownA [rect (.list [.a0]) (.list [userTok]), rect (.list [.a1]) (.list [r0])],
    .skill .itA, .a1, .repo .r0, .on⟩,
  ⟨"on-neither-rectangle", ownA [rect (.list [.a0]) (.list [userTok]), rect (.list [.a1]) (.list [r0])],
    .skill .itA, .a1, .user, .off⟩,
  ⟨"on-empty", ownA [], .skill .itA, .a0, .user, .off⟩,
  ⟨"retired", { base with retired := fun i => i == .itA }, .skill .itA, .a0, .user, .off⟩,
  ⟨"source-member", { base with sources := [srcAB everywhere] }, .skill .itA, .a0, .user, .on⟩,
  ⟨"source-off-hides-member", { base with sources := [srcAB nowhere] }, .skill .itA, .a0, .user, .off⟩,
  ⟨"source-off-keeps-own-entry", { ownA a0Only with sources := [srcAB nowhere] }, .skill .itA, .a0, .user, .on⟩,
  ⟨"source-or-own-entry", { ownA a0Only with sources := [srcAB [rect (.list [.a1]) .all]] },
    .skill .itA, .a1, .repo .r0, .on⟩,
  ⟨"source-exclude", { base with sources := [srcAB everywhere (fun i => i == .itA)] }, .skill .itA, .a0, .user, .off⟩,
  ⟨"source-exclude-sibling", { base with sources := [srcAB everywhere (fun i => i == .itA)] },
    .skill .itB, .a0, .user, .on⟩,
  ⟨"source-off-leaves-nonmember",
    { base with own := (fun i => if i == .itB then some everywhere else none),
                sources := [⟨fun i => i == .itA, fun _ => false, nowhere⟩] },
    .skill .itB, .a0, .user, .on⟩,
  ⟨"plugin-unmanaged", base, .plugin .pA, .a0, .user, .observed⟩,
  ⟨"plugin-inside-entry", { base with plugins := fun x => if x == .pA then some a0InR0 else none },
    .plugin .pA, .a0, .repo .r0, .on⟩,
  ⟨"plugin-other-agent", { base with plugins := fun x => if x == .pA then some a0InR0 else none },
    .plugin .pA, .a1, .repo .r0, .off⟩,
  ⟨"plugin-other-repo", { base with plugins := fun x => if x == .pA then some a0InR0 else none },
    .plugin .pA, .a0, .repo .r1, .off⟩,
  ⟨"plugin-user-scope", { base with plugins := fun x => if x == .pA then some a0InR0 else none },
    .plugin .pA, .a0, .user, .off⟩,
  ⟨"plugin-except", { base with plugins := fun x => if x == .pA then some [rect (.except none [.a1]) (.except none [r1])] else none },
    .plugin .pA, .a1, .repo .r0, .off⟩,
  ⟨"plugin-nowhere", { base with plugins := fun x => if x == .pA then some nowhere else none },
    .plugin .pA, .a0, .user, .off⟩,
  ⟨"plugin-entry-leaves-other-observed", { base with plugins := fun x => if x == .pA then some nowhere else none },
    .plugin .pB, .a0, .user, .observed⟩
]

#guard vectors.all fun v => stateOf v.policy v.subject v.agent v.scope == v.expected

#eval do
  for v in vectors do
    IO.println s!"VECTOR \{\"name\":{jsonStr v.name},\"policy\":{jsonStr (policyToml v.policy)},\"item\":{jsonStr v.subject.tag},\"agent\":{jsonStr v.agent.tag},\"repo\":{v.scope.json},\"state\":{jsonStr (stateOf v.policy v.subject v.agent v.scope).tag}}"

/-! ## 10. Witnesses: each theorem's hypotheses hold together for some input -/

private theorem except_wins.witness :
    ∃ (α : Type), ∃ (inn : Option (List α)), ∃ (ex : List α), ∃ (m : α → Bool), ∃ (x : α),
      x ∈ ex ∧ m x = true :=
  ⟨Bool, none, [true], id, true, List.mem_singleton_self _, rfl⟩

private theorem pattern_not_user.witness :
    ∃ (G : Groups), ∃ (b : Base), b ≠ Base.user :=
  ⟨fun _ => [], .star, by decide⟩

private theorem reaches_perm.witness :
    ∃ (G : Groups), ∃ (rs : Reach), ∃ (ts : Reach), ∃ (a : Agent), ∃ (s : Scope), List.Perm rs ts :=
  ⟨fun _ => [], [], [], .a0, .user, List.Perm.refl _⟩

private theorem retired_invisible.witness :
    ∃ (p : Policy), ∃ (i : Item), ∃ (a : Agent), ∃ (s : Scope), p.retired i = true :=
  ⟨{ base with retired := fun _ => true }, .itA, .a0, .user, rfl⟩

private theorem unmanaged_invisible.witness :
    ∃ (p : Policy), ∃ (i : Item), ∃ (a : Agent), ∃ (s : Scope),
      p.own i = none ∧ ∀ (src : Source), src ∈ p.sources → src.members i = false :=
  ⟨base, .itA, .a0, .user, rfl, fun _ h => by simp [base] at h⟩

private theorem explain_local.witness :
    ∃ (p : Policy), ∃ (q : Policy), ∃ (i : Item), ∃ (a : Agent), ∃ (s : Scope),
      q.own i = p.own i ∧ q.retired i = p.retired i ∧ q.sources = p.sources ∧ q.groups = p.groups :=
  ⟨base, base, .itA, .a0, .user, rfl, rfl, rfl, rfl⟩

private theorem managed_plugin_off_outside.witness :
    ∃ (p : Policy), ∃ (x : Plugin), ∃ (rs : Reach), ∃ (a : Agent), ∃ (s : Scope),
      p.plugins x = some rs ∧ reaches p.groups rs a s = false :=
  ⟨{ base with plugins := fun _ => some nowhere }, .pA, nowhere, .a0, .user, rfl, nowhere_empty _ _ _⟩

private theorem managed_plugin_on_inside.witness :
    ∃ (p : Policy), ∃ (x : Plugin), ∃ (rs : Reach), ∃ (a : Agent), ∃ (s : Scope),
      p.plugins x = some rs ∧ reaches p.groups rs a s = true :=
  ⟨{ base with plugins := fun _ => some everywhere }, .pA, everywhere, .a0, .user, rfl, everywhere_full _ _ _⟩

private theorem unmanaged_plugin_observed.witness :
    ∃ (p : Policy), ∃ (x : Plugin), ∃ (a : Agent), ∃ (s : Scope), p.plugins x = none :=
  ⟨base, .pA, .a0, .user, rfl⟩

private theorem source_off_hides_members.witness :
    ∃ (p : Policy), ∃ (i : Item), ∃ (a : Agent), ∃ (s : Scope), p.own i = none :=
  ⟨base, .itA, .a0, .user, rfl⟩

private theorem exclude_leaves_siblings.witness :
    ∃ (p : Policy), ∃ (i : Item), ∃ (j : Item), ∃ (a : Agent), ∃ (s : Scope), i ≠ j :=
  ⟨base, .itA, .itB, .a0, .user, by decide⟩

private theorem lever_keeps_user_visible.witness :
    ∃ (p : Policy), ∃ (a : Agent), ∃ (cs : List Repo), ∃ (c : Repo), c ∈ cs :=
  ⟨base, .a0, [.r0], .r0, List.mem_singleton_self _⟩

private theorem lever_undiscovered_keeps_user_placement.witness :
    ∃ (p : Policy), ∃ (a : Agent), ∃ (cs : List Repo), ∃ (c : Repo), c ∉ cs :=
  ⟨base, .a0, [], .r0, List.not_mem_nil⟩


/-! ## 11. A repo's own copy (`resolve.ts:112-119` `repoChoice`)

For a repo that ships a skill in tracked files: `subscribe` uses the repo's copy, `override` uses yours and
hides the repo's, `disable` turns both off. `copy` is the entries' `repo_copy` reaches. -/

inductive Choice
  | subscribe
  | override
  | disable
  deriving DecidableEq, Repr, BEq

def copyHolds (p : Policy) (copy : Item → Option Reach) (i : Item) (a : Agent) (c : Repo) : Bool :=
  match copy i with
  | none => false
  | some rs => reaches p.groups rs a (.repo c)

/-- `repoChoice(p, "skill:<i>", a, c, true)`. A retired skill has the `everywhere()` entry but no choice,
so the repo's copy stays as the agent has it. -/
def repoChoice (p : Policy) (copy : Item → Option Reach) (i : Item) (a : Agent) (c : Repo) : Option Choice :=
  if (p.own i).isNone || p.retired i then none
  else if copyHolds p copy i a c then some .subscribe
  else if explain p i a (.repo c) then some .override
  else some .disable

/-- An item with no entry has no choice: the repo's copy stays as the agent has it. -/
theorem choice_unmanaged (p : Policy) (copy : Item → Option Reach) (i : Item) (a : Agent) (c : Repo)
    (h : p.own i = none) : repoChoice p copy i a c = none := by
  simp [repoChoice, h]

/-- A retired skill has no choice either, so a repo's same-named copy is left alone. -/
theorem choice_retired (p : Policy) (copy : Item → Option Reach) (i : Item) (a : Agent) (c : Repo)
    (h : p.retired i = true) : repoChoice p copy i a c = none := by
  simp [repoChoice, h]

/-- With an entry, the repo's copy is used exactly where `repo_copy` reaches. -/
theorem choice_subscribe_iff (p : Policy) (copy : Item → Option Reach) (i : Item) (a : Agent) (c : Repo)
    (rs : Reach) (h : p.own i = some rs) (hr : p.retired i = false) :
    repoChoice p copy i a c = some .subscribe ↔ copyHolds p copy i a c = true := by
  unfold repoChoice
  cases hc : copyHolds p copy i a c <;> cases he : explain p i a (.repo c) <;> simp [h, hr, he]

/-- Outside `repo_copy`, an entry overrides where the item is visible and disables everywhere else. -/
theorem choice_outside_copy (p : Policy) (copy : Item → Option Reach) (i : Item) (a : Agent) (c : Repo)
    (rs : Reach) (h : p.own i = some rs) (hr : p.retired i = false) (hc : copyHolds p copy i a c = false) :
    repoChoice p copy i a c = some (if explain p i a (.repo c) then .override else .disable) := by
  unfold repoChoice
  cases he : explain p i a (.repo c) <;> simp [h, hr, hc, he]

private theorem choice_unmanaged.witness :
    ∃ (p : Policy), ∃ (copy : Item → Option Reach), ∃ (i : Item), ∃ (a : Agent), ∃ (c : Repo),
      p.own i = none :=
  ⟨base, fun _ => none, .itA, .a0, .r0, rfl⟩

private theorem choice_retired.witness :
    ∃ (p : Policy), ∃ (copy : Item → Option Reach), ∃ (i : Item), ∃ (a : Agent), ∃ (c : Repo),
      p.retired i = true :=
  ⟨{ base with retired := fun _ => true }, fun _ => none, .itA, .a0, .r0, rfl⟩

private theorem choice_subscribe_iff.witness :
    ∃ (p : Policy), ∃ (copy : Item → Option Reach), ∃ (i : Item), ∃ (a : Agent), ∃ (c : Repo), ∃ (rs : Reach),
      p.own i = some rs ∧ p.retired i = false :=
  ⟨ownA everywhere, fun _ => none, .itA, .a0, .r0, everywhere, rfl, rfl⟩

private theorem choice_outside_copy.witness :
    ∃ (p : Policy), ∃ (copy : Item → Option Reach), ∃ (i : Item), ∃ (a : Agent), ∃ (c : Repo), ∃ (rs : Reach),
      p.own i = some rs ∧ p.retired i = false ∧ copyHolds p copy i a c = false :=
  ⟨ownA everywhere, fun _ => none, .itA, .a0, .r0, everywhere, rfl, rfl, rfl⟩

/-! The choice vectors: `CHOICE` lines, in `tests/policy/choice-vectors.json`, which
`tests/policy/choice-vectors.test.ts` runs through `parsePolicy` and `repoChoice`. -/

def Choice.tag : Choice → String
  | .subscribe => "subscribe"
  | .override => "override"
  | .disable => "disable"

def choiceTag : Option Choice → String
  | none => "none"
  | some ch => ch.tag

structure ChoiceVector where
  name : String
  policy : Policy
  copy : Item → Option Reach
  item : Item
  agent : Agent
  repo : Repo
  expected : Option Choice

/-- The policy with each item's `repo_copy` written into its own entry. -/
def choiceToml (p : Policy) (copy : Item → Option Reach) : String :=
  let row (i : Item) : String :=
    if p.retired i then i.tag ++ " = { lifecycle = \"retired\" }" ++ nl
    else match p.own i with
    | none => ""
    | some rs =>
      let extra := match copy i with
        | none => []
        | some cs => ["repo_copy = " ++ inlineTable (reachKeys cs)]
      i.tag ++ " = " ++ inlineTable (reachKeys rs ++ extra) ++ nl
  let rows := String.join (allItems.map row)
  if rows.isEmpty then "" else "[skills]" ++ nl ++ rows

def copyA (rs : Reach) : Item → Option Reach := fun i => if i == .itA then some rs else none

def choiceVectors : List ChoiceVector := [
  ⟨"copy-holds", ownA everywhere, copyA a0InR0, .itA, .a0, .r0, some .subscribe⟩,
  ⟨"copy-other-agent", ownA everywhere, copyA a0InR0, .itA, .a1, .r0, some .override⟩,
  ⟨"copy-other-repo", ownA everywhere, copyA a0InR0, .itA, .a0, .r1, some .override⟩,
  ⟨"no-copy-visible", ownA a0Only, fun _ => none, .itA, .a0, .r0, some .override⟩,
  ⟨"no-copy-hidden", ownA a0Only, fun _ => none, .itA, .a1, .r0, some .disable⟩,
  ⟨"copy-wins-over-hidden", ownA a0Only, copyA [rect (.list [.a1]) .all], .itA, .a1, .r1, some .subscribe⟩,
  ⟨"no-entry", base, fun _ => none, .itA, .a0, .r0, none⟩,
  ⟨"retired", { ownA everywhere with retired := fun i => i == .itA }, fun _ => none, .itA, .a0, .r0, none⟩
]

#guard choiceVectors.all fun v => repoChoice v.policy v.copy v.item v.agent v.repo == v.expected

#eval do
  for v in choiceVectors do
    IO.println s!"CHOICE \{\"name\":{jsonStr v.name},\"policy\":{jsonStr (choiceToml v.policy v.copy)},\"item\":{jsonStr ("skill:" ++ v.item.tag)},\"agent\":{jsonStr v.agent.tag},\"repo\":{quoted (repoId v.repo)},\"choice\":{jsonStr (choiceTag (repoChoice v.policy v.copy v.item v.agent v.repo))}}"

/-! ## 12. Hooks (`resolve.ts:90`, `:142`, `parse.ts:416-428`)

A hook is delivered to the agent's user-level hooks file, so no repo scope sees it. The parser refuses a
hook reach that names a repo, but accepts an omitted `repos` axis, which `reaches` holds in every repo;
the guard in `explain` is what keeps such a hook out of repo scope. `hook` is the entry's reach, `none`
for a hook with no entry. -/

/-- `explain(p, "hook:<h>", a, s).visible` (`resolve.ts:84-103`). -/
def hookVisible (G : Groups) (hook : Option Reach) (a : Agent) (s : Scope) : Bool :=
  decide (s = .user) && (match hook with
    | none => false
    | some rs => reaches G rs a s)

/-- No repo scope sees a hook, whatever its entry reaches. -/
theorem hook_never_in_repo (G : Groups) (hook : Option Reach) (a : Agent) (r : Repo) :
    hookVisible G hook a (.repo r) = false := by
  simp [hookVisible]

/-- A visible hook is at user scope, and its own entry reaches the agent there. -/
theorem hook_user_scope_only (G : Groups) (hook : Option Reach) (a : Agent) (s : Scope)
    (h : hookVisible G hook a s = true) :
    s = .user ∧ ∃ rs, hook = some rs ∧ reaches G rs a .user = true := by
  unfold hookVisible at h
  rw [Bool.and_eq_true] at h
  obtain ⟨hs, hr⟩ := h
  have hs' : s = .user := of_decide_eq_true hs
  subst hs'
  cases hook with
  | none => cases hr
  | some rs => exact ⟨rfl, rs, rfl, hr⟩

private theorem hook_user_scope_only.witness :
    ∃ (G : Groups), ∃ (hook : Option Reach), ∃ (a : Agent), ∃ (s : Scope),
      hookVisible G hook a s = true :=
  ⟨fun _ => [], some everywhere, .a0, .user, by decide⟩

-- An omitted `repos` axis reaches every repo, and the hook still stays out of repo scope.
#guard reaches (fun _ => []) everywhere .a0 (.repo .r0) && !hookVisible (fun _ => []) (some everywhere) .a0 (.repo .r0)
-- A hook is visible at user scope for the agents its entry names, and for no other.
#guard hookVisible (fun _ => []) (some a0Only) .a0 .user && !hookVisible (fun _ => []) (some a0Only) .a1 .user
-- A hook with no entry is visible nowhere.
#guard allAgents.all fun a => allScopes.all fun s => !hookVisible (fun _ => []) none a s

/-! The hook vectors: `HOOK` lines, one JSON object each, in the shape of the `CHOICE` lines. No test
file reads them yet; `explain` and `effective(...).hooks` are the functions to run them through. -/

structure HookVector where
  name : String
  hook : Option Reach
  agent : Agent
  scope : Scope
  expected : Bool

def hookToml : Option Reach → String
  | none => ""
  | some rs => "[hook.hA]" ++ nl ++ "event = \"after_tool\"" ++ nl ++ "command = \"true\"" ++ nl ++
      String.join ((reachKeys rs).map fun l => l ++ nl)

def hookVectors : List HookVector := [
  ⟨"hook-user-scope", some everywhere, .a0, .user, true⟩,
  ⟨"hook-omitted-repos-not-in-repo", some everywhere, .a0, .repo .r0, false⟩,
  ⟨"hook-agent-listed", some a0Only, .a0, .user, true⟩,
  ⟨"hook-agent-not-listed", some a0Only, .a1, .user, false⟩,
  ⟨"hook-user-token", some [rect .all (.list [userTok])], .a1, .user, true⟩,
  ⟨"hook-user-token-not-in-repo", some [rect .all (.list [userTok])], .a1, .repo .r1, false⟩,
  ⟨"hook-nowhere", some nowhere, .a0, .user, false⟩,
  ⟨"hook-no-entry", none, .a0, .user, false⟩
]

#guard hookVectors.all fun v => hookVisible (fun _ => []) v.hook v.agent v.scope == v.expected

#eval do
  for v in hookVectors do
    IO.println s!"HOOK \{\"name\":{jsonStr v.name},\"policy\":{jsonStr (hookToml v.hook)},\"item\":\"hook:hA\",\"agent\":{jsonStr v.agent.tag},\"repo\":{v.scope.json},\"visible\":{v.expected}}"

end PolicyResolution
