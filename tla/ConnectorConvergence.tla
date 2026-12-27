---- MODULE ConnectorConvergence ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one or more devices share an enplace policy repo, each
   with its own claude.ai connector inventory from `claude mcp list`. Each
   device records what it observes in its own file, devices/<device>.toml,
   and no device writes another's. Syncs run strictly one at a time. A sync
   pulls, runs the external stage (read this device's own file, query, write
   the file when what was observed changed, strip a legacy [external] section
   from enplace.toml), then commits and pushes.

   This replaces the shared [external] merge the model described before commit
   141cf16: mergeExternal, the device-local reported set and writeExternal are
   gone, and with them removal authority, because a file has one writer.

   The questions:
     1. Does a sync ever change another device's file?
     2. Does a failed query change this device's file?
     3. Is the file rewritten when what was observed did not change? The
        observation time moves every sync, so a rewrite is always a commit.
     4. With stable inventories, do commits stop, and does every device's file
        end up holding that device's inventory?

   Sources followed:
     src/sync.ts:311-312       withLock / withCommandLock: one sync at a time
     src/sync.ts:363           pull stage, before the policy is read
     src/sync.ts:592-613       the external stage
     src/sync.ts:595-596       readInventories, then `previous` is this
                               device's own entries and nobody else's
     src/sync.ts:601-604       discoverInventory with that `previous`
     src/sync.ts:608           writeInventory; a true result adds only
                               devices/<device>.toml to the paths to commit
     src/sync.ts:610-612       stripExternal: a legacy [external] section is
                               removed from enplace.toml, once
     src/sync.ts:638,1223-1233 commitStage: commits the written paths when one
                               is dirty or a commit is ahead, then pushes
     src/repo.ts:112           pull: fetch, then fast-forward
     src/external.ts:393-400   parseConnectors: one name per `claude.ai <name>:`
     src/external.ts:402-420   connectors(): a successful `claude mcp list`
                               yields exactly the device's own connectors; a
                               non-zero exit or a thrown error copies this
                               device's previous connector entries (410-413)
     src/external.ts:548-560   discoverInventory: the device, the observation
                               time and what was found
     src/inventory.ts:68-85    readInventories: one inventory per file name
     src/inventory.ts:89-102   body: plugins and external entries, sorted,
                               without the observation time
     src/inventory.ts:105-127  writeInventory: writes devices/<inv.device>.toml
                               only when the body differs from the file's, and
                               never creates a file for an empty inventory
                               (115-116)
     src/policy/edit.ts:481    stripExternal

   Entry identity: a connector entry is fully determined by its name, because
   owner, agents (["claude"]), scope ("everywhere"), provides
   (["mcp:claude.ai <name>"]) and control are constants of that name
   (external.ts:415-418). The model tracks connector names, not serialized
   entries; writeInventory compares bodies, which is equality of these name
   sets. An absent file reads as an empty body and an empty inventory writes
   none (inventory.ts:115-116), so "absent" and "empty" are one value here.

   Variables:
     pc, who, lastQuery   the running sync (one at a time) and the outcome of
                          its `claude mcp list` call
     wroteFile            this sync's writeInventory returned true
     wrotePolicy          this sync removed a legacy [external] section
     justChanged          the last commit stage made a commit
     seen                 each device's working copy of every device's file
                          after its pull, as connector-name sets
     seenLegacy           whether each device's working copy of enplace.toml
                          still has an [external] section
     inv                  connector names each device's `claude mcp list` reports
     fail, change         per-device budgets for failed queries and for
                          inventory changes (see Assumptions)
     shared               each device's file on the shared branch
     legacy               enplace.toml on the shared branch has [external]

   Assumptions:
   - One sync at a time. The lock covers every stage and a racing sync returns
     sync_busy (src/sync.ts:311-312), so no step of one sync interleaves with
     another on the same device. Across devices the model also runs one sync at
     a time: every pull is a completed fast-forward and every push succeeds, so
     each commit is on the shared branch before the next sync starts. Two
     devices never write the same path, so a real concurrent push only costs a
     replay. Push failure, dirty, diverged and offline clones are outside the
     model.
   - Device names are distinct. Two devices configured with one name would
     share a file and take turns rewriting it; nothing in this stage checks.
   - A device's inventory only changes between its syncs (InventoryChange needs
     pc = "idle"). `claude mcp list` answers atomically inside the external
     stage, so an account change during a sync would be indistinguishable from
     one just before it. inv is always a subset of Cap(d), the connectors that
     device's claude.ai account can report; Has bounds that universe.
   - `change[d]` bounds how many times a device's inventory may change, and
     `fail[d]` how many of its queries fail. Both are environment budgets and
     neither is fair, so the model also covers runs that stop changing.
   - Plugins and the non-connector external entries (plugin:, repo-skills:,
     repo-mcp:) are discovered from files on the device and cannot fail the
     way the query does. They are part of the same body and the same
     comparison, and are not modelled.
   - The stage is skipped when the policy has errors (src/sync.ts:594), and the
     dashboard token (609) is another file. Neither is modelled.
   - The only edits a sync makes are the inventory file and the [external]
     strip. Intake, capture, .gitignore and render are abstracted away, so a
     commit happens exactly when one of those two wrote.
   - init: every device's file holds CommittedAtStart, which need not match
     its inventory (a stale file), every device has its whole account inventory
     (inv = Cap) and its budgets, and enplace.toml has an [external] section
     when LegacyAtStart.

   Fairness: device timers and git hooks keep every device syncing, modelled as
   strong fairness on StartSync(d) for each d: at an idle point each StartSync(d)
   is enabled, so SF forces every device to run infinitely often, which the
   convergence properties need. WF on Pull, External and Commit finishes each
   started sync. InventoryChange has no fairness: it stands for a user editing
   their claude.ai account, which the model must not assume happens, and its
   budget makes the environment eventually constant.
*)
EXTENDS Naturals, FiniteSets

\* Devices: the syncing devices, e.g. {d1, d2}
\* Connectors: the connector-name universe, e.g. {c1, c2}
\* Has: the connector each device's account can report, e.g. {{d1,c1},{d2,c2}}
\*      (one two-element set per {device, connector} pair)
\* CommittedAtStart: connector names in every device's file when the model starts
\* LegacyAtStart: enplace.toml starts with an [external] section
\* QueryBudget: failed `claude mcp list` calls each device may have
\* Changes: inventory changes each device's account may make
CONSTANTS Devices, Connectors, Has, CommittedAtStart, LegacyAtStart, QueryBudget, Changes

NoDevice == "no-device"
Stages == {"idle", "pull", "external", "commit"}
Queries == {"none", "ok", "failed"}
Files == [Devices -> SUBSET Connectors]

VARIABLES pc, who, lastQuery, wroteFile, wrotePolicy, justChanged, seen, seenLegacy, fail, inv, change, shared, legacy

runv == <<pc, who, lastQuery, wroteFile, wrotePolicy, justChanged>>   \* the sync in progress
local == <<seen, seenLegacy, fail, inv, change>>                      \* what each device holds
public == <<shared, legacy>>                                          \* the shared branch
vars == <<runv, local, public>>

\* What this device's claude.ai account can report. Has holds one two-element
\* set per {device, connector} pair.
Cap(d) == {c \in Connectors : {d, c} \in Has}

\* `previous` (src/sync.ts:596): this device's own entries in its working copy.
Previous == seen[who][who]

\* writeInventory's comparison (src/inventory.ts:116): the bodies differ. The
\* observation time is not part of a body.
Differs(prev, next) == prev # next

\* writeInventory (src/inventory.ts:105-127, called at src/sync.ts:608): the
\* file it writes is named by inv.device, which is this device, and every
\* other device's file in the working copy is left as pulled.
Written(found) == [seen[who] EXCEPT ![who] = found]

\* The external stage's effect on the working copy (src/sync.ts:595-612).
\* `found` is what discoverInventory returns for connectors.
Record(found) ==
  /\ wroteFile' = Differs(Previous, found)
  /\ seen' = [seen EXCEPT ![who] = IF Differs(Previous, found) THEN Written(found) ELSE seen[who]]
  /\ wrotePolicy' = seenLegacy[who]
  /\ seenLegacy' = [seenLegacy EXCEPT ![who] = FALSE]

Init ==
  /\ pc = "idle"
  /\ who = NoDevice
  /\ lastQuery = "none"
  /\ wroteFile = FALSE
  /\ wrotePolicy = FALSE
  /\ justChanged = FALSE
  /\ seen = [d \in Devices |-> [e \in Devices |-> CommittedAtStart]]
  /\ seenLegacy = [d \in Devices |-> LegacyAtStart]
  /\ fail = [d \in Devices |-> QueryBudget]
  /\ inv = [d \in Devices |-> Cap(d)]
  /\ change = [d \in Devices |-> Changes]
  /\ shared = [e \in Devices |-> CommittedAtStart]
  /\ legacy = LegacyAtStart

\* A sync takes the lock and starts with its pull (src/sync.ts:311-312, 363).
StartSync(d) ==
  /\ pc = "idle"
  /\ who' = d
  /\ pc' = "pull"
  /\ lastQuery' = "none"
  /\ wroteFile' = FALSE
  /\ wrotePolicy' = FALSE
  /\ justChanged' = FALSE
  /\ UNCHANGED <<local, public>>

\* pull: fetch + fast-forward, so the working copy becomes the shared branch
\* (src/repo.ts:112). The policy and the inventories are read only after this.
Pull ==
  /\ pc = "pull"
  /\ seen' = [seen EXCEPT ![who] = shared]
  /\ seenLegacy' = [seenLegacy EXCEPT ![who] = legacy]
  /\ pc' = "external"
  /\ UNCHANGED <<who, lastQuery, wroteFile, wrotePolicy, justChanged, fail, inv, change, public>>

\* `claude mcp list` succeeded: found is this device's own inventory
\* (src/external.ts:414-419).
Success ==
  /\ lastQuery' = "ok"
  /\ UNCHANGED fail
  /\ Record(inv[who])

\* `claude mcp list` failed: connectors() copies this device's previous
\* connector entries into found (src/external.ts:410-413), so the body is the
\* file's own and writeInventory writes nothing.
Failure ==
  /\ lastQuery' = "failed"
  /\ fail[who] > 0
  /\ fail' = [fail EXCEPT ![who] = fail[who] - 1]
  /\ Record(Previous)

External ==
  /\ pc = "external"
  /\ pc' = "commit"
  /\ UNCHANGED <<who, justChanged, inv, change, public>>
  /\ (Success \/ Failure)

\* commitStage (src/sync.ts:1223-1233): commit the paths this sync wrote, then
\* push. A written inventory file is always dirty, because it carries a new
\* observation time even when its body is the one already committed.
Dirty == wroteFile \/ wrotePolicy

Commit ==
  /\ pc = "commit"
  /\ pc' = "idle"
  /\ who' = NoDevice
  /\ IF Dirty
     THEN /\ shared' = seen[who]
          /\ legacy' = seenLegacy[who]
     ELSE UNCHANGED public
  /\ justChanged' = Dirty
  /\ UNCHANGED <<lastQuery, wroteFile, wrotePolicy, local>>

\* The user adds or removes a connector in their claude.ai account between
\* syncs, so the next `claude mcp list` reports a different set.
InventoryChange ==
  /\ pc = "idle"
  /\ \E d \in Devices :
       /\ change[d] > 0
       /\ change' = [change EXCEPT ![d] = change[d] - 1]
       /\ \E c \in Cap(d) :
            \/ /\ c \in inv[d]
               /\ inv' = [inv EXCEPT ![d] = inv[d] \ {c}]
            \/ /\ c \notin inv[d]
               /\ inv' = [inv EXCEPT ![d] = inv[d] \cup {c}]
  /\ UNCHANGED <<runv, seen, seenLegacy, fail, public>>

Next == (\/ \E d \in Devices : StartSync(d)
         \/ Pull \/ External \/ Commit \/ InventoryChange)

Spec == Init /\ [][Next]_vars
        /\ (\A d \in Devices : SF_vars(StartSync(d)))
        /\ WF_vars(Pull) /\ WF_vars(External) /\ WF_vars(Commit)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages
  /\ who \in Devices \cup {NoDevice}
  /\ lastQuery \in Queries
  /\ wroteFile \in BOOLEAN
  /\ wrotePolicy \in BOOLEAN
  /\ justChanged \in BOOLEAN
  /\ seen \in [Devices -> Files]
  /\ seenLegacy \in [Devices -> BOOLEAN]
  /\ fail \in [Devices -> 0..QueryBudget]
  /\ inv \in [Devices -> SUBSET Connectors]
  /\ \A d \in Devices : inv[d] \subseteq Cap(d)
  /\ change \in [Devices -> 0..Changes]
  /\ shared \in Files
  /\ legacy \in BOOLEAN

\* A sync writes only its own file: at the commit stage every other device's
\* file in the working copy is still the pulled one. `shared` is the pulled
\* branch there, because Commit is the only step that changes it.
WritesOwnOnly == pc = "commit" => \A e \in Devices \ {who} : seen[who][e] = shared[e]

\* A failed query changes nothing in the inventory: the carry-forward at
\* src/external.ts:410-413 makes the body the file's own, so writeInventory
\* returns false and the file is the pulled one.
NoWriteOnFailure == (pc = "commit" /\ lastQuery = "failed") => (~wroteFile /\ seen[who][who] = shared[who])

\* The file is written only when what was observed changed
\* (src/inventory.ts:116), so a sync that learned nothing new commits no
\* observation time.
NoChurn == (pc = "commit" /\ wroteFile) => seen[who][who] # shared[who]

\* A successful sync leaves this device's file holding exactly what its query
\* reported, additions and removals alike.
RecordsOwn == (pc = "commit" /\ lastQuery = "ok") => seen[who][who] = inv[who]

\* A legacy [external] section, once removed, does not come back.
LegacyStays == legacy => LegacyAtStart

\* No perpetual commits: with inventories that stop changing, only finitely
\* many commit stages commit.
CommitsStop == <>[](justChanged = FALSE)

\* Every device's file ends up holding that device's inventory, and the legacy
\* section is gone.
Converges == <>[]((\A d \in Devices : shared[d] = inv[d]) /\ ~legacy)

\* ---- reach predicates -----------------------------------------------------
\* The carry-forward boundary: the commit stage runs after a failed query that
\* had entries to carry.
CarriedForward == pc = "commit" /\ lastQuery = "failed" /\ seen[who][who] # {}
\* A failed query on a device whose file is stale: the stale file stays.
StaleKept == pc = "commit" /\ lastQuery = "failed" /\ seen[who][who] # inv[who]
\* WritesOwnOnly's non-vacuity: a sync wrote its file while another device's
\* file held something different.
WroteBesideAnother == pc = "commit" /\ wroteFile /\ \E e \in Devices \ {who} : shared[e] # seen[who][who]
\* A successful query that writes nothing, which is what NoChurn protects.
Quiet == pc = "commit" /\ lastQuery = "ok" /\ ~wroteFile /\ inv[who] # {}
\* A device recorded the removal of a connector its file held.
RemovalRecorded == pc = "commit" /\ wroteFile /\ \E c \in shared[who] : c \notin seen[who][who]
\* Two devices record the same connector, each in its own file.
BothRecord == \E d, e \in Devices : d # e /\ shared[d] \cap shared[e] # {}
\* The legacy section was stripped and committed.
LegacyStripped == LegacyAtStart /\ ~legacy
====
