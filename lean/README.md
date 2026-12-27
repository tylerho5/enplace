# Sequential proofs

These Lean 4 models check pure, sequential functions. Lean proves each statement for every input, under the
assumptions in the model's header, so there is no finite size to report. The `#guard` vectors in a model are
its own verdicts for named inputs; the native tests compare those verdicts with the TypeScript, which is what
ties a hand-written model to the code.

| Model | Code guarantee | Boundaries |
|---|---|---|
| `CredentialFlow` | A native server definition that carries a credential in its command, its url, its args or its native extra keys is refused, and the policy text comes back byte for byte with no change recorded. An accepted definition carries no credential value at all, and the `[mcp.*]` block it writes is the same block with every env value and the OAuth client secret value erased, so only credential names reach the synced policy. One exception to the refusal and to both claims about an accepted definition, C2 below: a token attached to a header flag, as in `--header=<token>`, is accepted and written to the policy. A refusal's public sinks are the same for any two definitions the same check refuses, so they carry nothing from either but which of the two checks fired. Repo-URL redaction masks userinfo, except the bare login of an ssh URL, and every `&` or `;` part of the query and the fragment; a part with a redaction name keeps the name. Not vacuous in either direction: clean definitions are accepted and every credential class is refused. | The credential classes over `command`/`args`/`url`/`env`, plus a captured OAuth client secret and native extra keys flattened to key and string value; ASCII strings with no line breaks; no `new URL` normalisation; public sinks limited to the policy text, the change summaries and the needs-you code and action; redaction of one URL in the form the header describes. Blocked on product bug C1 for three credential names (below). |
| `OutcomeAlgebra` | `exitCode` returns 3 for a conflict, 2 for a refusal and the planned exit for a plan, and 1 exactly when a completed result has a needs-you. A render row is applied only for a successful write that changed the state, a failed row keeps before equal to after, the journal holds one entry per applied row in order, a merged result keeps the command's applied rows and adds no duplicate, a conflict outranks completed work, and a dry run changes neither the native state nor the journal. | Native states collapsed to present or absent; item, agent, scope and layer as tags; a plan's exit is 0 or 2 as a hypothesis, because `status` sets 1. Not modelled: a skipped sync that returns `refused`, the MCP partial write, a blocked journal and `restartNotes`. |
| `PolicyReplay` | Replay re-applies each local entry edit to the remote file. An entry only the local commit changed takes the local value. An entry both sides changed the same way is left alone. An entry both sides changed differently refuses the whole replay, so the branch keeps the remote's text. A key with no op keeps the remote's value, ops on different keys commute, and replaying an op on its own result changes nothing. A removed definition only checks; export keys compose per key, a removed key as null; a followed source's pin stays out of the comparison; a follow move lands only where the remote still follows from the same pin. | One table as a map from a key to an optional value, compared with `=`; independent tables; at most one op per key in a commit. Not modelled: TOML text, parse errors, non-policy files, the rebase that runs first and git mechanics. Two gaps in the code are recorded in the header and not proved away (R1, R2 below). |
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
- `redact_covers_classifier`, `maskable_covers_classifier`: no name the model's classifier marks is missing from
  the redactor's list, and a well-formed one is masked.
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

Two product bugs are recorded in the model's header, each reproduced against the code:

- **C1, which blocks the model.** `src/policy/parse.ts:55` treats `pat`, `pwd` and `bearer` as credential
  names. `src/redact.ts:7` does not list them, so `redactUrl "/local/x?pat=SECRET123"` returns its input.
  `redact_covers_classifier` is false for the classifier as the code has it. The theorem is unchanged, and the
  model's classifier leaves those three names out until the redactor lists them. For those names the model
  does not describe the code: the code refuses `--bearer abc123` and the model accepts it. The mutation "the
  names blocked on C1 are classified" restores them and fails that theorem.
- **C2.** A token attached to a header flag, as in `--header=ghp_…`, is accepted, because
  `flagCredential` (`src/policy/parse.ts:117`) does not test a header flag's value as a token and an attached
  value is never read as a positional. Capture then writes the token into the synced policy. The model
  transcribes the code and two vectors pin the behaviour.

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
  diagnostic is redacted in `src/repo.ts`; the model does not cover that use, and C1 shows there.
- The shell-string recursion of the argument classifier is bounded by the longest argument's length. Each
  level reads shorter words, so the bound is never reached; that is argued in the header, not proved.
- Two classifier boundaries are outside the model: a credential passed as a separate token that begins with
  `-` is read as another flag, and an absolute URL is required, so a schemeless string in the `url` field is
  not classified.

## `PolicyReplay`

Two gaps in the replay code are recorded in the model's header, each reproduced through `pull` with two
clones:

- **R1.** `opsBetween` (`src/repo.ts:292-351`) never compares `policy.agents`, `policy.hook`, `dashboard` or
  `min_version`. A commit that edits only those, such as `enplace ignore mcp:x --agent a`, yields no op. When
  that commit is replayed, the result is the remote's text and the edit is gone, with nothing reported.
- **R2.** `src/repo.ts:420-421` exempts `pin` and `follow` from the previous-value guard, so a pin the local
  commit set on purpose replaces a different pin the remote set on purpose. Every other field refuses.
  `exempt_field_overwrites_remote_change` states what the code does.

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
