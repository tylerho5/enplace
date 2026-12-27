# Sequential proofs

These Lean 4 models check pure, sequential functions. Lean proves each statement for every input, under the
assumptions in the model's header, so there is no finite size to report. The `#guard` vectors in a model are
its own verdicts for named inputs; the native tests compare those verdicts with the TypeScript, which is what
ties a hand-written model to the code.

| Model | Code guarantee | Boundaries |
|---|---|---|
| `CredentialFlow` | A native server definition that carries a credential in its command, its url, its args or its native extra keys is refused, and the policy text comes back byte for byte with no change recorded. An accepted definition carries no credential value at all, and the `[mcp.*]` block it writes is the same block with every env value and the OAuth client secret value erased, so only credential names reach the synced policy. A refusal's public sinks are the same for any two definitions the same check refuses, so they carry nothing from either but which of the two checks fired. Repo-URL redaction masks userinfo, except the bare login of an ssh URL, and every `&` or `;` part of the query and the fragment; a part with a redaction name keeps the name. Not vacuous in either direction: clean definitions are accepted and every credential class is refused. | The credential classes over `command`/`args`/`url`/`env`, plus a captured OAuth client secret and native extra keys flattened to key and string value; ASCII strings with no line breaks; no `new URL` normalisation; public sinks limited to the policy text, the change summaries and the needs-you code and action; redaction of one URL in the form the header describes. |
| `OutcomeAlgebra` | `exitCode` returns 3 for a conflict, 2 for a refusal and the planned exit for a plan, and 1 exactly when a completed result has a needs-you. A render row is applied only for a successful write that changed the state, a failed row keeps before equal to after, the journal holds one entry per applied row in order, a merged result keeps the command's applied rows and adds no duplicate, a conflict outranks completed work, and a dry run changes neither the native state nor the journal. | Native states collapsed to present or absent; item, agent, scope and layer as tags; a plan's exit is 0 or 2 as a hypothesis, because `status` sets 1. Not modelled: a skipped sync that returns `refused`, the MCP partial write, a blocked journal and `restartNotes`. |
| `PolicyReplay` | Replay re-applies each local entry edit to the remote file. An entry only the local commit changed takes the local value. An entry both sides changed the same way is left alone. An entry both sides changed differently refuses the whole replay, so the branch keeps the remote's text; that holds for every field of a source, `pin` and `follow` included. The one exemption is a pin the remote moved only by its own recorded follow moves since the pin the local change started from: a deliberate local source update lands over it. A commit that edits a part of the policy no op covers refuses, so a replay that lands has dropped no edit. A key with no op keeps the remote's value, ops on different keys commute, and replaying an op on its own result changes nothing. A removed definition only checks; export keys compose per key, a removed key as null; a removed hook only checks, and a commit that defines or changes one refuses; a followed source's pin stays out of the comparison; a follow move lands only where the remote still follows from the same pin. | One table as a map from a key to an optional value, compared with `=`; independent tables; at most one op per key in a commit; the recorded follow moves of one source at a time. Not modelled: TOML text, parse errors, non-policy files, the rebase that runs first and git mechanics. One gap in the code, a skipped commit, lies outside the model (below). |
| `PolicyResolution` | A skill is visible exactly when it is not retired and the cell is in its own entry's reach or in the reach of a source that picks it and does not exclude it. A reach is the union of its rectangles in any order, and an `except` token removes a cell whatever `in` holds. `"user"` holds only user scope and a repo pattern never holds it. A managed plugin is on inside its entry and off outside it. Both skill-placement strategies give an agent, in every discovered checkout, exactly what that checkout resolves; in a checkout the device never discovered, a lever agent loads its user placement unchanged. A shared family root is written only where every reader resolves the item or already links it at user scope. A repo's own copy is used exactly where `repo_copy` reaches. A hook is visible only at user scope, where its entry reaches the agent. | Two agents, two repos plus user scope, two skills, two plugins, one `[groups]` key. A repo token is `"user"`, a literal identity, `*` or a group key. Not modelled: the `give`, `deny`, `only` and `fmt` edits, `--here`, the owned "on" over a committed "off", and `repoOnly` items. |

A theorem here is a claim about a total function that Lean proves for every input. There is no fairness or
liveness involved and no invariant that "stays true after a step". Each model's header maps its definitions to
source lines and lists its assumptions.

## `CredentialFlow`

- `refusal_is_complete`, `refusal_keeps_policy_text`: every credentialed definition produces the
  `capture_secret_inline` refusal with the reason of the check that fired, and that refusal returns the input
  policy text unchanged with no change recorded.
- `no_leak`, `accepted_has_no_credential_values`, `policy_block_ignores_secret_values`: an accepted definition
  carries no credential value, and the block written for it is identical after every env value and the client
  secret value are erased.
- `refusal_emits_nothing`, `refusal_leaks_nothing`, `refusal_why_is_fixed`: a refusal's sinks are identical for
  any two definitions the same check refuses, the reason is one of two fixed sentences, and no sensitive value
  of the definition is one of the sinks.
- `redact_covers_classifier`, `maskable_covers_classifier`: every name the classifier marks, `pat`, `pwd` and
  `bearer` included, is a name the redactor masks. Those short names match as whole words only, so `path` stays
  readable; guards check both directions.
- `redact_part_shape`, `redact_query_secret`, `redact_query_masks_plain`, `redact_query_masks_every_part`: every
  part of a query comes back as `[redacted]` or as a redaction name followed by `=[redacted]`, so no value
  survives and an ordinary name is masked with its value.
- `redact_userinfo_parts`, `redact_userinfo_masks_non_ssh`: userinfo is masked unless it is the bare login of an
  `ssh` or `git+ssh` URL.
- `redact_fragment_masks_opaque`, `redact_fragment_masks_secret_param`: a fragment is masked the same way, and
  an opaque run at its start is replaced.
- `redact_plain`: text with no `://` and no `?`, `&`, `;` or `#` is returned unchanged.
- `safe_url_hides_credential`, `safe_url_keeps_clean_url`: `safeValue` redacts a URL the classifier marks and
  prints a clean one unchanged.

A value attached to a flag, as in `--header=<token>`, goes through the same checks as a separate argument. The
vectors cover a token, a header line, a URL, an assignment and a shell string attached to a flag.

A shell string and the command line are split into words twice, as `wordSplits` does, and a credential in either
split refuses. One split keeps a quoted section with the text it is attached to, which reads
`--header="Bearer <token>"` as one flag. The other splits at every quote, which finds a flag inside a quoted
section attached to other text, as in `sh -c"server --token <token>"`. The vectors cover both.

Limits:

- The model is hand-written, not generated from the TypeScript. It describes `src/policy/parse.ts`,
  `src/capture.ts` and `src/redact.ts` by hand, and `src/repo.ts` only through its use of the redactor; a
  change there needs a matching change here.
- It does not model `new URL` normalisation (percent-decoding, default ports, relative resolution), so a
  string the modelled parser reads differently from `new URL` is not covered.
- It does not check that `parsePolicy` rejects a policy that already holds a credential, and it does not model
  the conflict-record sink or the `owned.json` hashes of native definitions, which include env values.
- Other callers of the same classifier and redactor are not covered: `findSecret` in
  `src/commands/secret.ts`, `sourceUrlCredential` and `redactRepoArg` in `src/commands/sources.ts`, a hook
  command's check in `parsePolicy`, and the separate classifier for synced personal files in
  `src/memory/guard.ts`.
- Redaction leaves an opaque **path** segment alone, while the classifier marks one as a credential, because
  `redactUrl` cannot distinguish a token-shaped path from a legitimate repository name such as
  `https://github.com/acme/skills-2026-release.git`. An `install` message can therefore still print a URL the
  classifier calls credential-bearing; that is an open decision, recorded rather than proved.
- The modelled `redactUrl` covers one URL with no whitespace, no trailing punctuation, no `&` or `;` in its
  path or kept login and no second `#` in its fragment, and text with no `://` that no pass can change. For
  any other string it returns `none`. Production runs the same passes over free text, which is how a git
  diagnostic is redacted in `src/repo.ts`; the model does not cover that use.
- The recursion of the argument classifier, on an attached flag value or a shell string, is bounded by the longest argument's length. Each
  level reads shorter text, so the bound is never reached; that is argued in the header, not proved.
- Two classifier boundaries are outside the model: a credential passed as a separate token that begins with
  `-` is read as another flag, and an absolute URL is required, so a schemeless string in the `url` field is
  not classified.

## `PolicyReplay`

- `both_changed_refuses`, `refusal_changes_nothing`: an entry both sides changed differently refuses, and
  nothing of that replay lands.
- `source_field_conflict_refuses`: a local change to any field of a source refuses when the remote changed that
  field to a different value. Two pins are decided by another rule: a local pin that moved by a recorded follow
  move (`follow_lands_from_same_pin`, `follow_stale_is_noop`), and a remote pin that only followed (next).
- `deliberate_edit_lands_over_follow_moves`: a deliberate source update lands its `pin` and `follow` over a pin
  the remote only followed. The remote's recorded moves lead in one run to its pin, from the pin the local commit
  started from or from the pin an unpushed run of local follow moves left on its way there, and the remote
  changed no other field to a different value.
- `remote_pin_set_after_its_moves_refuses`, `remote_pin_set_between_moves_refuses`: a pin the remote set on
  purpose still refuses, whether it is the remote's last change or the remote followed on from it.
- `moves_merge_to_their_last_run`: merging the recorded moves of several commits gives the one move from the first
  pin of their last unbroken run to its end, which is why a deliberate pin between two moves is noticed.
- `deliberate_edit_guards_pin_and_follow`: a deliberate edit to `pin` or `follow` also refuses when the remote
  changed the other one of the two. No recorded move excuses a changed `follow`.
- `unreplayed_edit_refuses`, `unreplayed_edit_refuses_the_replay`: a commit that edits `min_version`,
  `dashboard`, or an agent setting other than its ignore list refuses, wherever it stands among the local
  commits. The model holds these as one opaque value, as the code does, so a field added to `Policy` later is
  covered too.
- `ignore_conflict_refuses`, `hook_definition_refuses`, `hook_removal_conflict_refuses`,
  `hook_removal_checks_like_a_definition`: an ignore list is guarded like any other entry, a hook replays only as
  a removal, and a removal refuses where the remote changed the hook.
- `replay_drops_no_edit`, `replay_keeps_remote_edits`: after a commit that did not refuse, every entry and ignore
  list it changed holds the local value, every hook it changed is a removal the remote does not contradict,
  nothing else was edited, and everything the commit left alone is the remote's. They cover the tables whose ops
  write directly (`reach`, `repo_copy`, `groups`, export keys), ignore lists, hooks and the unreplayed parts.
  Definitions and sources have their own theorems.

One gap in the replay code lies outside the model, reproduced through `pull` with two clones: `planReplay`
(`src/repo.ts:563`) skips a commit whose parent policy does not parse. When both devices repair such a policy and
the local repair also edits an entry, the replay lands the remote's text and the edit is gone, with nothing
reported.

## Recheck

The `verify-formal` skill (`.agents/skills/verify-formal/SKILL.md`) covers when to run these checks and how to update a
model. Run from the repository root:

```sh
npm run verify:formal -- PolicyReplay
npm run verify:formal -- CredentialFlow OutcomeAlgebra PolicyReplay PolicyResolution --mutations
```

Run `npm run verify:formal -- --changed --full` once, as the last step on a branch before the PR is marked ready; it
picks the models whose header names a file changed since the branch left `origin/main`. Naming a model reruns it
quickly after a fix. `npm run typecheck` and `npm test` are separate working checks.

The Lean check must report PASS with no `sorry` and no axiom beyond `propext`, `Classical.choice` and
`Quot.sound`; the mutation run must report every mutation DETECTED and no UNCOVERED property. A mutation that
removes a definition's last use of an instance argument changes the type of every theorem that names the
definition, and the run then stops without a verdict, so keep the use in the mutated text. Changing a
statement's type or a definition's body needs a re-record first:
`lean-check.sh "$PWD/lean" --freeze Model/<Model>.lean`. No CI job is added by these models.
