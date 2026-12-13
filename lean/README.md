# Sequential proofs

These Lean 4 models check pure, sequential functions. Lean proves each statement for every input, under the
assumptions in the model's header, so there is no finite size to report. The `#guard` vectors in a model are
its own verdicts for named inputs; the native tests compare those verdicts with the TypeScript, which is what
ties a hand-written model to the code.

| Model | Code guarantee | Boundaries |
|---|---|---|
| `CredentialFlow` | A native server definition that carries a credential in its url, its args or its native extra keys is refused, and the policy text comes back byte for byte with no change recorded. An accepted definition carries no credential value at all, and the `[mcp.*]` block it writes is the same block with every env value and the OAuth client secret value erased, so only credential names reach the synced policy. A refusal's public sinks are the same for any two refusing definitions, so they carry nothing from either. Repo-URL redaction masks userinfo, the value of every parameter whose name the classifier marks, and a credential fragment. Not vacuous in either direction: clean definitions are accepted and every credential class is refused. | The nine credential classes over `command`/`args`/`url`/`env`, plus a captured OAuth client secret and native extra keys flattened to key and string value; ASCII strings, so `String.length` matches JS; no `new URL` normalisation; public sinks limited to the policy text, the change summaries and the needs-you code and action. |

A theorem here is a claim about a total function that Lean proves for every input. There is no fairness or
liveness involved and no invariant that "stays true after a step".

- `refusal_is_complete`, `refusal_keeps_policy_text`: every credentialed definition produces the
  `capture_secret_inline` refusal, and that refusal returns the input policy text unchanged with no change
  recorded.
- `no_leak`, `accepted_has_no_credential_values`, `policy_block_ignores_secret_values`: an accepted definition
  carries no credential value, and the block written for it is identical after every env value and the client
  secret value are erased.
- `refusal_emits_nothing`, `refusal_leaks_nothing`: a refusal's sinks are identical for any two refusing
  definitions, and no sensitive value of either is one of them.
- `redact_covers_classifier`, `maskable_covers_classifier`: no name the classifier marks is missing from the
  redactor's list, and a well-formed one is masked.
- `redact_userinfo_parts`, `redact_query_names`, `redact_query_secret`, `redact_query_keeps_plain`,
  `redact_fragment_masks_opaque`, `redact_fragment_masks_secret_param`, `redact_plain`: redaction masks
  userinfo and every masked name's value, keeps a name it does not mask, replaces an opaque fragment run, and
  returns a string it cannot parse as a URL unchanged.
- `safe_url_hides_credential`, `safe_url_keeps_clean_url`: `safeValue` redacts a URL the classifier marks and
  prints a clean one unchanged.

Limits:

- The model is hand-written, not generated from the TypeScript. It describes `src/policy/parse.ts`,
  `src/capture.ts` and `src/redact.ts` by hand, and `src/repo.ts` only through its use of the redactor; a
  change there needs a matching change here.
- It does not model `new URL` normalisation (percent-decoding, default ports, relative resolution), so a
  string the modelled parser reads differently from `new URL` is not covered.
- It does not check that `parsePolicy` rejects a policy that already holds a credential, and it does not model
  the conflict-record sink or the `owned.json` hashes of native definitions, which include env values.
- Redaction leaves an opaque **path** segment alone, while the classifier marks one as a credential, because
  `redactUrl` cannot distinguish a token-shaped path from a legitimate repository name such as
  `https://github.com/acme/skills-2026-release.git`. An `install` message can therefore still print a URL the
  classifier calls credential-bearing; that is an open decision, recorded rather than proved.
- The modelled `redactUrl` describes a URL. Production runs the same passes over free text, which is how a git
  diagnostic is redacted in `src/repo.ts`; the model does not cover that use.
- The model renders a query from parsed pairs, so `?a=1&&b=2` renders as `?a=1&=&b=2`; production rewrites the
  raw text.
- Two pre-existing classifier boundaries are outside the model: a credential passed as a separate token that
  begins with `-` is read as another flag, and an absolute URL is required, so a schemeless string in the
  `url` field is not classified.

## Recheck

The `verify-formal` skill (`.agents/skills/verify-formal/SKILL.md`) covers when to run these checks and how to update a
model. Run from the repository root:

```sh
npm run verify:formal -- CredentialFlow
npm run verify:formal -- CredentialFlow --mutations
```

Run `npm run verify:formal -- --changed --full` once, as the last step on a branch before the PR is marked ready; it
picks the models whose header names a file changed since the branch left `origin/main`. Naming a model reruns it
quickly after a fix. `npm run typecheck` and `npm test` are separate working checks.

The Lean check must report PASS with no `sorry` and no axiom beyond `propext`, `Classical.choice` and
`Quot.sound`; the mutation run must report every mutation DETECTED and no UNCOVERED property. Changing a
statement's type or a definition's body needs a re-record first:
`lean-check.sh "$PWD/lean" --freeze Model/CredentialFlow.lean`. No CI job is added by this model.
