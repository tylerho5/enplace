/-!
# Credential flow through the policy classifier, capture and install

This model follows:

* `src/policy/parse.ts:40-41` — `CREDENTIAL_WORDS`, `AUTH_HEADER`; `:45-47` — `TOKEN_PREFIXES`,
  `TOKEN_BODY_MIN`, `tokenValue`; `:51-52` — `opaqueSegment`; `:55-62` — `CREDENTIAL_NAME_WORDS`,
  `CREDENTIAL_WORD_END`, `credentialName`.
* `src/policy/parse.ts:65-69` — `credentialParams`; `:73-81` — `assignmentName`, `assignmentCredential`.
* `src/policy/parse.ts:85-95` — `urlCredential`; `:109-112` — `headerCredential`; `:119-123` —
  `nativeCredential`, the same checks over an agent's native keys; `:126-128` — `words`,
  `wordsSplitAtQuotes` and `wordSplits`; `:130-146` — `argsCredential`, which calls itself on an attached
  flag value and on each split of a shell string; `:150-154` — `inlineCredential`, which reads each split
  of the command line like the args.
* `src/capture.ts:108-143` — `toDef`, its two `capture_secret_inline` refusals (`:121-122`), and the
  native OAuth client secret it turns into a credential name (`:134-138`); `:164-178` — `safeValue`;
  `:296-301` — the refusal `needsYou` construction.
* `src/importer.ts:163-168` — the same refusal in the import plan.
* `src/redact.ts:7-10` — `REDACTED_WORD`, `redactedName`, `PARAM`, `OPAQUE_FRAGMENT`; `:15-23` —
  the URL, authority, ssh and punctuation patterns; `:27-32` — `maskParams`; `:35-37` —
  `maskNamedParams`; `:45-73` — `redactUrl` and its three passes. `install` prints a repo URL through
  it, and so does `remoteReasonLine` (`src/repo.ts:628-633`) for a git diagnostic, because git quotes
  the whole remote URL on a fetch or push failure.

The classifier modelled here is the one in the source. A URL carries a credential when
it has userinfo, a non-empty query, an opaque path segment, credential-named
`name=value` pairs in its fragment (`&` or `;` separated, both sides non-empty) or an opaque
`/`-separated fragment part. An opaque segment is a token value, 32 or more hex characters, or 20 or
more characters holding a letter and a digit. A token value starts with a well-known prefix and has a
body of 16 or more `[\w-]` characters. A header value names a credential-marked header. A `KEY=VALUE`
token in any position has a credential-named key and a non-empty value. A positional and a native
string are also tested as token values. A value attached to a flag (`--flag=value`) and the words of a
shell string are each classified as an argument list of their own; a separate flag value is read as
the next argument. A shell string and the command line are split into words twice, once keeping a
quoted section with the text it is attached to and once splitting at every quote, and a credential in
either split counts. A name is credential-marked when it is an auth header name,
or one of its words ends in a credential word (or `authorization`), with an optional `s`, or is a
whole-word credential name.

Assumptions, repeated in the report:

* Strings are ASCII with no line breaks, so `String.length` matches JS `String.length`, `\s` matches
  `Char.isWhitespace`, and `.` in a regex matches every character.
* `new URL` normalisation (percent-decoding, default ports, relative resolution)
  is not modelled; the parser here is the textual decomposition the classifier
  needs.  A URL the modelled parser rejects is not credential bearing, which
  matches `urlCredential`'s `catch { return false }`.
* The public sinks modelled are the written policy text, the printed change
  summaries and the `needsYou` code and action.  The credential store and the
  native per-agent config may hold values.  The model does not check that a
  policy file which already contains a credential is rejected by `parsePolicy`.
* The recursion of `argsCredential` is bounded by the longest argument's length (`nestingBound`). Each
  level reads an attached value or words shorter than the argument they came from, so the bound is
  never reached; that is argued, not proved.
* A native table is flattened to pairs of a key and one string value, so nested native tables and
  native arrays are outside the model.
* `redactUrl` is three textual passes over free text. The model covers two kinds of string and
  returns `none` for any other. One is a single URL: a valid scheme at the start, no whitespace, and
  the form `Cut.modelled` describes, for which the second and third passes change nothing the first
  pass left except an opaque run at the start of the fragment. The other is text with no `://` and no
  `?`, `&`, `;` or `#`, which no pass can change. Free text around a URL, trailing punctuation, and the
  second pass on text outside a URL are outside the model. That pass masks a parameter by the same
  `redactName`.
* Redaction does not mask an opaque **path** segment, while the classifier marks one
  as a credential.  `redactUrl` cannot tell `https://h/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b`
  from the legitimate `https://github.com/acme/skills-2026-release.git`, so masking it
  would replace real repository names; the model follows the code and leaves the path
  alone.  An `install` message can therefore still print a URL the classifier calls
  credential bearing.  This is an open decision, recorded, not a property proved here.
* `refusalAction` names the item and the check that refused. `refusal_leaks_nothing` therefore states
  that the refusal outcome is the *same* for any two definitions the same check refuses, and
  `refusal_why_is_fixed` that the check is all the outcome tells apart.

Other callers of the same classifier and redactor that the model does not cover: `parsePolicy`'s
refusals (`src/policy/parse.ts:399`, `:558`, `:653`), `findSecret` (`src/commands/secret.ts:25-45`),
`sourceUrlCredential` and `redactRepoArg` (`src/commands/sources.ts:111-118`), and the separate
classifier for synced personal files in `src/memory/guard.ts`.

Unfinished proofs use `sorry`, which `lean-check.sh` rejects; the frozen
`.statements` file records types and definition bodies.
-/

namespace CredentialFlow

/-! ## String primitives -/

/-- A string's characters in lower case: the `i` flag of the name tests. -/
def lower (s : String) : List Char := s.toList.map Char.toLower

/-- `needle` occurs in `hay` as a run of adjacent characters. -/
def containsL (needle : List Char) : List Char → Bool
  | [] => needle.isPrefixOf []
  | c :: cs => needle.isPrefixOf (c :: cs) || containsL needle cs

/-- A case-insensitive substring test. -/
def mentions (needle hay : String) : Bool := containsL (lower needle) (lower hay)

/-- `CREDENTIAL_WORDS` of `src/policy/parse.ts:40`. -/
def secretWords : List String :=
  ["token", "key", "secret", "password", "auth", "credential", "cookie"]

/-- `AUTH_HEADER` of `src/policy/parse.ts:41`. -/
def authHeaderNames : List String :=
  ["authorization", "proxy-authorization", "cookie", "set-cookie"]

def authHeaderName (s : String) : Bool := authHeaderNames.any fun h => lower s == lower h

def isAsciiLetter (c : Char) : Bool := ('a' ≤ c && c ≤ 'z') || ('A' ≤ c && c ≤ 'Z')

def isAsciiDigit (c : Char) : Bool := '0' ≤ c && c ≤ '9'

def isSchemeChar (c : Char) : Bool := isAsciiLetter c || isAsciiDigit c || c = '+' || c = '-' || c = '.'

/-- `[\w.-]` of the flag regex in `argsCredential`. -/
def isFlagNameChar (c : Char) : Bool :=
  isAsciiLetter c || isAsciiDigit c || c = '_' || c = '.' || c = '-'

def hasLetter (s : String) : Bool := s.toList.any isAsciiLetter

def hasDigit (s : String) : Bool := s.toList.any isAsciiDigit

/-- `TOKEN_PREFIXES` of `src/policy/parse.ts:45`. -/
def tokenPrefixes : List String :=
  ["sk-", "sk_live", "sk_test", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xox", "AKIA", "AIza"]

/-- `TOKEN_BODY_MIN` of `src/policy/parse.ts:46`. -/
def tokenBodyMin : Nat := 16

/-- `[\w-]` of `tokenValue`. -/
def isTokenChar (c : Char) : Bool := isAsciiLetter c || isAsciiDigit c || c = '_' || c = '-'

/-- `tokenValue` of `src/policy/parse.ts:47`: a well-known prefix, only `[\w-]` characters, and a body of
`tokenBodyMin` or more characters after the prefix. -/
def tokenValue (v : String) : Bool :=
  tokenPrefixes.any fun p =>
    p.toList.isPrefixOf v.toList && v.toList.all isTokenChar && v.length - p.length ≥ tokenBodyMin

def isHexChar (c : Char) : Bool := isAsciiDigit c || ('a' ≤ c && c ≤ 'f') || ('A' ≤ c && c ≤ 'F')

/-- `opaqueSegment` of `src/policy/parse.ts:51-52`: a token, 32 or more hex characters, or 20 characters
or more holding a letter and a digit. -/
def opaqueSegment (seg : String) : Bool :=
  tokenValue seg || (seg.length ≥ 32 && seg.toList.all isHexChar) || (seg.length ≥ 20 && hasLetter seg && hasDigit seg)

/-- Split at the first occurrence of `c`; the right part keeps its separators. -/
def breakChar (c : Char) : List Char → Option (List Char × List Char)
  | [] => none
  | x :: xs =>
    if x = c then some ([], xs)
    else
      match breakChar c xs with
      | none => none
      | some (a, b) => some (x :: a, b)

/-- Split at the last occurrence of `c`, as `new URL` does for `@` in the authority. -/
def breakCharLast (c : Char) : List Char → Option (List Char × List Char)
  | [] => none
  | x :: xs =>
    match breakCharLast c xs with
    | some (a, b) => some (x :: a, b)
    | none => if x = c then some ([], xs) else none

def breakAt (c : Char) (s : String) : Option (String × String) :=
  match breakChar c s.toList with
  | none => none
  | some (a, b) => some (String.ofList a, String.ofList b)

def breakAtLast (c : Char) (s : String) : Option (String × String) :=
  match breakCharLast c s.toList with
  | none => none
  | some (a, b) => some (String.ofList a, String.ofList b)

def breakStr (sep s : String) : Option (String × String) :=
  match s.splitOn sep with
  | [] => none
  | [_] => none
  | x :: rest => some (x, String.intercalate sep rest)

/-! ## Header and `KEY=VALUE` classification -/

/-- The name matched by `/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*\S/`, the header test of
`headerCredential` (`src/policy/parse.ts:110`). -/
def headerName (value : String) : Option String :=
  match value.toList.dropWhile Char.isWhitespace with
  | [] => none
  | c :: cs =>
    if !isAsciiLetter c then none
    else
      let nameChar : Char → Bool := fun x => isAsciiLetter x || isAsciiDigit x || x = '_' || x = '-'
      let name := String.ofList ((c :: cs).takeWhile nameChar)
      match ((c :: cs).dropWhile nameChar).dropWhile Char.isWhitespace with
      | ':' :: after =>
        match after.dropWhile Char.isWhitespace with
        | [] => none
        | _ => some name
      | _ => none

/-- A character of the separator run `[_.\-\s]+` that `credentialName` splits a name on. -/
def isNameSep (c : Char) : Bool := c = '_' || c = '.' || c = '-' || c.isWhitespace

def isLowerOrDigit (c : Char) : Bool := ('a' ≤ c && c ≤ 'z') || isAsciiDigit c

def isUpper (c : Char) : Bool := 'A' ≤ c && c ≤ 'Z'

/-- `name.split(/[_.\-\s]+|(?<=[a-z0-9])(?=[A-Z])/)` of `src/policy/parse.ts:62`: the words of a name,
cut at each separator and at each lower-case letter or digit that an upper-case letter follows. A run
of separators yields empty words here where the code yields none; no test below holds for an empty word. -/
def nameWords : List Char → List (List Char)
  | [] => [[]]
  | c :: cs =>
    match nameWords cs with
    | [] => [[c]]
    | w :: ws =>
      if isNameSep c then [] :: w :: ws
      else if isLowerOrDigit c && (cs.head?.map isUpper).getD false then [c] :: w :: ws
      else (c :: w) :: ws

/-- The words of `CREDENTIAL_WORD_END` (`src/policy/parse.ts:59`): `CREDENTIAL_WORDS` and `authorization`. -/
def wordEndWords : List String := secretWords ++ ["authorization"]

/-- `CREDENTIAL_WORD_END.test w`: the word ends in one of `wordEndWords`, or in one followed by `s`. -/
def credentialWordEnd (w : List Char) : Bool :=
  wordEndWords.any fun c =>
    (lower c).isSuffixOf (w.map Char.toLower) || (lower c ++ ['s']).isSuffixOf (w.map Char.toLower)

/-- `CREDENTIAL_NAME_WORDS` of `src/policy/parse.ts:55`: names that count as a whole word only. -/
def credentialNameWords : List String := ["pat", "pwd", "passwd", "bearer"]

/-- `credentialName` of `src/policy/parse.ts:60-62`: an auth header name, or a name one of whose words
ends in a credential word or is one of the whole-word names. The header, the parameter, the flag and
the native-key checks share it, and so does the redactor. -/
def credentialName (s : String) : Bool :=
  authHeaderName s ||
    (nameWords s.toList).any fun w =>
      credentialWordEnd w || credentialNameWords.any fun n => w.map Char.toLower == lower n

/-- `headerCredential` of `src/policy/parse.ts:109-112`. -/
def headerCredential (value : String) : Bool :=
  match headerName value with
  | none => false
  | some n => credentialName n

/-- `assignmentName` of `src/policy/parse.ts:73-75`: the last `_`, `-` or `.` segment of
the name ends in a credential word (or the name is an auth header name). -/
def assignmentName (s : String) : Bool :=
  let seg := (((s.toList.splitOn '_').flatMap fun a => (a.splitOn '-').flatMap fun b => b.splitOn '.').getLast?.getD [])
  secretWords.any (fun w => (String.ofList seg).toLower.endsWith w) || authHeaderName s

/-- `assignmentCredential` of `src/policy/parse.ts:78-81`: `KEY=VALUE` with a
non-empty credential-named key and a non-empty value, split at the first `=`. -/
def assignmentCredential (value : String) : Bool :=
  match breakAt '=' value with
  | none => false
  | some (k, v) => !k.isEmpty && !v.isEmpty && assignmentName k

/-! ## URLs -/

structure Url where
  scheme : String
  userinfo : Option (String × String)
  host : String
  path : List String
  query : List (String × String)
  fragment : Option String
deriving Repr, DecidableEq

def parsePair (s : String) : String × String :=
  match breakAt '=' s with
  | none => (s, "")
  | some (k, v) => (k, v)

/-- Query and fragment pairs. An empty query string is no query at all, which
matches `u.search.length > 1` in `urlCredential`. -/
def parseQuery (q : String) : List (String × String) :=
  if q.isEmpty then [] else (q.splitOn "&").map parsePair

/-- Split a query or fragment into parameters on `&` and `;`, as `credentialParams` does. -/
def splitParams (s : String) : List String :=
  (s.toList.splitOn '&').flatMap fun part => (part.splitOn ';').map String.ofList

/-- `credentialParams` of `src/policy/parse.ts:65-69`: a `name=value` pair with both
sides non-empty and a credential-marked name. -/
def credentialParams (text : String) : Bool :=
  (splitParams text).any fun p =>
    match breakAt '=' p with
    | none => false
    | some (k, v) => !k.isEmpty && !v.isEmpty && credentialName k

/-- A fragment that carries credential-named pairs, or a `/`-separated part that is
opaque (`src/policy/parse.ts:88-91`). -/
def fragmentCredential (f : String) : Bool :=
  credentialParams f || (f.splitOn "/").any opaqueSegment

def schemeOk (scheme : String) : Bool :=
  match scheme.toList with
  | [] => false
  | c :: cs => isAsciiLetter c && cs.all isSchemeChar

/-- `URL_LIKE` plus the textual decomposition `new URL` performs. -/
def parseUrl (s : String) : Option Url :=
  match breakStr "://" s with
  | none => none
  | some (scheme, rest) =>
    if !schemeOk scheme then none
    else
      let (beforeFrag, fragment) :=
        match breakAt '#' rest with
        | none => (rest, none)
        | some (a, b) => (a, some b)
      let (beforeQuery, query) :=
        match breakAt '?' beforeFrag with
        | none => (beforeFrag, [])
        | some (a, b) => (a, parseQuery b)
      let (authority, path) :=
        match breakAt '/' beforeQuery with
        | none => (beforeQuery, [])
        | some (a, b) => (a, b.splitOn "/")
      let (userinfo, host) :=
        match breakAtLast '@' authority with
        | none => (none, authority)
        | some (u, h) =>
          (some (match breakAt ':' u with
            | none => (u, "")
            | some (a, b) => (a, b)), h)
      some { scheme, userinfo, host, path, query, fragment }

/-- `marked b xs` is `xs` when the classifier's mark `b` is set and empty
otherwise, so a mark that did not fire contributes no value that could leak. -/
def marked (b : Bool) (xs : List String) : List String := if b then xs else []

/-- Concatenate the payload of every mark that fired. -/
def gather : List (Bool × List String) → List String
  | [] => []
  | (b, xs) :: rest => marked b xs ++ gather rest

theorem gather_nil_of_clean : ∀ (ms : List (Bool × List String)),
    (ms.map fun m => m.1).any id = false → gather ms = []
  | [], _ => rfl
  | (b, xs) :: rest, h => by
    have h' : b = false ∧ (rest.map fun m => m.1).any id = false := by
      simpa [List.any_cons, Bool.or_eq_false_iff] using h
    obtain ⟨hb, hr⟩ := h'
    simp [gather, marked, hb, gather_nil_of_clean rest hr]

def Url.hasUserinfo (u : Url) : Bool :=
  match u.userinfo with
  | none => false
  | some (a, b) => !a.isEmpty || !b.isEmpty

def Url.hasQuery (u : Url) : Bool := !u.query.isEmpty

def Url.hasOpaqueSegment (u : Url) : Bool := u.path.any opaqueSegment

def Url.hasCredFragment (u : Url) : Bool :=
  match u.fragment with
  | none => false
  | some f => fragmentCredential f

/-- The classifier's marks for one URL: one entry per credential class, each with
the value it exposes. -/
def Url.marks (u : Url) : List (Bool × List String) :=
  [ (u.hasUserinfo, match u.userinfo with | none => [] | some (a, b) => [a, b]),
    (u.hasQuery, u.query.flatMap fun p => [p.1, p.2]),
    (u.hasOpaqueSegment, u.path),
    (u.hasCredFragment, u.fragment.toList) ]

/-- `urlCredential` of `src/policy/parse.ts:85-95`: userinfo, a non-empty query, an
opaque path segment, or a credential fragment. -/
def Url.cred (u : Url) : Bool := (u.marks.map fun m => m.1).any id

/-- Every value the URL exposes through a fired mark. -/
def Url.creds (u : Url) : List String := gather u.marks

theorem creds_nil_of_clean (u : Url) (h : u.cred = false) : u.creds = [] :=
  gather_nil_of_clean u.marks h

def urlCredsOf : Option String → List String
  | none => []
  | some u =>
    match parseUrl u with
    | none => []
    | some p => p.creds

def urlCredentialStr (s : String) : Bool :=
  match parseUrl s with
  | none => false
  | some u => u.cred

/-! ## Tokens as the classifier sees them -/

/-- One argument: a flag with the separate value it peeks at, a flag with an attached `=value`, or a
positional. -/
inductive Tok where
  | flag (name : String) (value : Option String)
  | attached (name value : String)
  | pos (text : String)
deriving Repr, DecidableEq

/-- `/^--?([\w.-]+)(?:=(.*))?$/` of `argsCredential` (`src/policy/parse.ts:133`). Where the text
after `--` does not match, the regex backtracks and reads the second dash as part of the name. -/
def flagSplit (s : String) : Option (String × Option String) :=
  match s.toList with
  | '-' :: '-' :: rest => (flagSplitBody rest).or (flagSplitBody ('-' :: rest))
  | '-' :: rest => flagSplitBody rest
  | _ => none
where
  flagSplitBody (rest : List Char) : Option (String × Option String) :=
    let name := rest.takeWhile isFlagNameChar
    if name.isEmpty then none
    else
      match rest.dropWhile isFlagNameChar with
      | [] => some (String.ofList name, none)
      | '=' :: value => some (String.ofList name, some (String.ofList value))
      | _ => none

/-- The argument walk of `argsCredential` (`src/policy/parse.ts:130-146`). Every argument is scanned on its
own; a flag's separate value is only *peeked* at, matching the `continue` in the source loop. -/
def parseArgs : List String → List Tok
  | [] => []
  | [a] =>
    match flagSplit a with
    | some (name, some v) => [.attached name v]
    | some (name, none) => [.flag name none]
    | none => [.pos a]
  | a :: v :: rest =>
    match flagSplit a with
    | some (name, some val) => .attached name val :: parseArgs (v :: rest)
    | some (name, none) =>
      if v.startsWith "-" then .flag name none :: parseArgs (v :: rest)
      else .flag name (some v) :: parseArgs (v :: rest)
    | none => .pos a :: parseArgs (v :: rest)

/-! ## Shell strings -/

/-- `wordsSplitAtQuotes` of `src/policy/parse.ts:127`: the matches of `/"[^"]*"|'[^']*'|\S+/g`, outer quotes removed.
At a quote with a later matching quote the word is the text between them; otherwise it is the run of
non-whitespace characters. The first argument bounds the number of words by the string's length. -/
def wordsSplitAtQuotesAux : Nat → List Char → List String
  | 0, _ => []
  | n + 1, cs =>
    match cs.dropWhile Char.isWhitespace with
    | [] => []
    | c :: rest =>
      let run := String.ofList ((c :: rest).takeWhile fun x => !x.isWhitespace)
      let afterRun := (c :: rest).dropWhile fun x => !x.isWhitespace
      if c = '"' ∨ c = '\'' then
        match breakChar c rest with
        | some (inner, after) => String.ofList inner :: wordsSplitAtQuotesAux n after
        | none => run :: wordsSplitAtQuotesAux n afterRun
      else run :: wordsSplitAtQuotesAux n afterRun

def wordsSplitAtQuotes (s : String) : List String := wordsSplitAtQuotesAux s.length s.toList

/-- One match of `/(?:"[^"]*"|'[^']*'|\S)+/` and the text after it: a quote with a later matching quote
takes the section between them whole, whitespace included, and any other character is taken alone up to
the next whitespace. The first argument bounds the number of steps by the text's length. -/
def takeWord : Nat → List Char → List Char × List Char
  | 0, cs => ([], cs)
  | _, [] => ([], [])
  | n + 1, c :: rest =>
    if c.isWhitespace then ([], c :: rest)
    else
      let section? := if c = '"' ∨ c = '\'' then breakChar c rest else none
      match section? with
      | some (inner, after) =>
        let next := takeWord n after
        (c :: inner ++ c :: next.1, next.2)
      | none =>
        let next := takeWord n rest
        (c :: next.1, next.2)

/-- The replace in `words`, `/^([^\s"'=]+=)?(["'])(.*)\2$/` to `$1$3`: a word that is one quoted text, or a
`name=` followed by one, loses the outer quotes. -/
def unquoteWord (w : List Char) : List Char :=
  let name := w.takeWhile fun c => !(c.isWhitespace || c = '"' || c = '\'' || c = '=')
  let start := if !name.isEmpty && (w.drop name.length).head? = some '=' then name.length + 1 else 0
  match w.drop start with
  | q :: rest =>
    if (q = '"' ∨ q = '\'') ∧ rest.getLast? = some q then w.take start ++ rest.dropLast else w
  | [] => w

def wordsAux : Nat → List Char → List String
  | 0, _ => []
  | n + 1, cs =>
    match cs.dropWhile Char.isWhitespace with
    | [] => []
    | c :: rest =>
      let word := takeWord (rest.length + 1) (c :: rest)
      String.ofList (unquoteWord word.1) :: wordsAux n word.2

/-- `words` of `src/policy/parse.ts:126`: a quoted section stays with the text it is attached to, so
`--header="Bearer x"` is one word. -/
def words (s : String) : List String := wordsAux s.length s.toList

/-- `wordSplits` (`src/policy/parse.ts:128`). -/
def wordSplits (s : String) : List (List String) := [words s, wordsSplitAtQuotes s]

/-- The argument lists a shell string holds (`src/policy/parse.ts:143`): each split of an argument with
whitespace that has more than one word. -/
def shellStrings (a : String) : List (List String) :=
  if a.toList.any Char.isWhitespace then (wordSplits a).filter fun inner => inner.length > 1 else []

/-! ## The argument classifier -/

/-- `value && credentialName(m[1])` (`src/policy/parse.ts:136`). -/
def flagNameCredential (name value : String) : Bool := credentialName name && !value.isEmpty

/-- The classifier's marks for one argument, each with the value it exposes: for a flag, its
credential-named name; for an attached value, also the value read as an argument of its own; for a
positional, the header line, the URL, the `KEY=VALUE` token, the token value and the shell string.
`nested` is `argsCredential` one level down. -/
def Tok.marks (nested : List String → Bool) : Tok → List (Bool × List String)
  | .flag _ none => []
  | .flag name (some v) => [ (flagNameCredential name v, [v]) ]
  | .attached name v =>
    [ (flagNameCredential name v, [v]),
      (!v.isEmpty && nested [v], [v]) ]
  | .pos t =>
    [ (headerCredential t, [t]),
      (urlCredentialStr t, urlCredsOf (some t)),
      (assignmentCredential t, [t]),
      (tokenValue t, [t]),
      ((shellStrings t).any nested, [t]) ]

/-- One turn of the loop in `argsCredential` (`src/policy/parse.ts:132-144`): one disjunct per class. -/
def tokenCredential (nested : List String → Bool) (t : Tok) : Bool := ((t.marks nested).map fun m => m.1).any id

def tokenCreds (nested : List String → Bool) (t : Tok) : List String := gather (t.marks nested)

theorem tokenCreds_nil (nested : List String → Bool) (t : Tok) (h : tokenCredential nested t = false) :
    tokenCreds nested t = [] :=
  gather_nil_of_clean (t.marks nested) h

/-- `argsCredential` of `src/policy/parse.ts:130-146`, cut off after the given number of nested calls;
see `nestingBound`. -/
def argsCredentialN : Nat → List String → Bool
  | 0, _ => false
  | n + 1, args => (parseArgs args).any (tokenCredential (argsCredentialN n))

/-- The longest argument's length. Each nested call of `argsCredential` reads an attached value or the
words of a shell string, and each of those is shorter than the argument it came from, so the nesting
never reaches this bound. That is argued here and not proved. -/
def nestingBound (args : List String) : Nat := (args.map String.length).foldl max 0

/-- `argsCredential` of `src/policy/parse.ts:130-146`. -/
def argsCredential (args : List String) : Bool :=
  (parseArgs args).any (tokenCredential (argsCredentialN (nestingBound args)))

/-- Every value the argument list exposes through a fired mark. -/
def argCreds (args : List String) : List String :=
  (parseArgs args).flatMap (tokenCreds (argsCredentialN (nestingBound args)))

/-! ## The definition and its classification -/

/-- `clientSecret` is the native OAuth client secret (Pi `oauth.clientSecret`, Codex
`oauth.client_secret`) paired with the credential name capture stores it under.
`extras` are the native keys with no common model, each flattened to its key and one
string value; capture writes them to the `native.<agent>` table. -/
structure Def where
  command : String
  args : List String
  url : Option String
  env : List (String × String)
  clientSecret : Option (String × String)
  extras : List (String × String)
deriving Repr, DecidableEq

def urlCredentialOf : Option String → Bool
  | none => false
  | some u => urlCredentialStr u

/-! ## The credential values a definition carries -/

/-- `nativeCredential` (`src/policy/parse.ts:119-123`) for one flattened native key: a credential-named
key with text under it, or a value the url, header, assignment or token checks mark. -/
def extraCredential (p : String × String) : Bool :=
  (credentialName p.1 && !p.2.isEmpty) || urlCredentialStr p.2 || headerCredential p.2 || assignmentCredential p.2 || tokenValue p.2

def extraCreds (p : String × String) : List String := marked (extraCredential p) [p.2]

/-- `wordSplits(def.command).some(argsCredential)` of `inlineCredential` (`src/policy/parse.ts:152`): each
split of the command line is read like the args. -/
def commandCredential (command : String) : Bool := (wordSplits command).any argsCredential

/-- `inlineCredential ({ url, args, command })` (`src/policy/parse.ts:150-154`), the first refusal check
of `toDef` (`src/capture.ts:121`). -/
def inlineCred (d : Def) : Bool :=
  urlCredentialOf d.url || commandCredential d.command || argsCredential d.args

/-- `nativeCredential` of the native keys, the second refusal check (`src/capture.ts:122`). -/
def nativeCred (d : Def) : Bool := d.extras.any extraCredential

/-- The refusal condition: either check fires. -/
def requiresRefusal (d : Def) : Bool := inlineCred d || nativeCred d

def credentialValues (d : Def) : List String :=
  marked (urlCredentialOf d.url) (urlCredsOf d.url) ++ (wordSplits d.command).flatMap argCreds ++ argCreds d.args
    ++ d.extras.flatMap extraCreds

/-- Every sensitive value `d` carries: its credentials, its environment values and its
client secret. -/
def sensitiveValues (d : Def) : List String :=
  credentialValues d ++ d.env.map (fun p => p.2) ++ d.clientSecret.toList.map fun p => p.2

private theorem flatMap_creds_nil (nested : List String → Bool) : ∀ (ts : List Tok),
    ts.any (tokenCredential nested) = false → ts.flatMap (tokenCreds nested) = []
  | [], _ => by simp
  | t :: ts, h => by
    simp only [List.any_cons, Bool.or_eq_false_iff] at h
    obtain ⟨h1, h2⟩ := h
    simp [List.flatMap_cons, tokenCreds_nil nested t h1, flatMap_creds_nil nested ts h2]

theorem flatMap_extraCreds_nil : ∀ (xs : List (String × String)), xs.any extraCredential = false →
    xs.flatMap extraCreds = []
  | [], _ => by simp
  | x :: xs, h => by
    simp only [List.any_cons, Bool.or_eq_false_iff] at h
    obtain ⟨h1, h2⟩ := h
    simp [List.flatMap_cons, extraCreds, marked, h1, flatMap_extraCreds_nil xs h2]

theorem urlCredsOf_nil (u : Option String) (h : urlCredentialOf u = false) :
    urlCredsOf u = [] := by
  cases u with
  | none => rfl
  | some s =>
    have hs : urlCredentialStr s = false := by simpa [urlCredentialOf] using h
    cases hp : parseUrl s with
    | none => simp [urlCredsOf, hp]
    | some p =>
      have hcred : p.cred = false := by simpa [urlCredentialStr, hp] using hs
      simp [urlCredsOf, hp, creds_nil_of_clean p hcred]

/-- An argument list the classifier accepts exposes no value. -/
theorem argCreds_nil (args : List String) (h : argsCredential args = false) : argCreds args = [] := by
  unfold argsCredential at h
  unfold argCreds
  exact flatMap_creds_nil _ _ h

/-! ## Policy rendering and the capture outcome -/

/-- The `[mcp.<item>]` block `capture` writes: command, args, env *names* and the client
secret's credential *name*. -/
def defBlock (item : String) (d : Def) : String :=
  "\n[mcp." ++ item ++ "]\ncommand = " ++ d.command
  ++ "\nargs = [" ++ String.intercalate ", " d.args ++ "]"
  ++ "\nurl = " ++ d.url.getD ""
  ++ "\nenv = [" ++ String.intercalate ", " (d.env.map fun p => p.1) ++ "]"
  ++ "\noauth = { client_secret = " ++ ((d.clientSecret.map fun p => p.1).getD "") ++ " }"
  ++ "\n[mcp." ++ item ++ ".native.agent]" ++ String.intercalate "" (d.extras.map fun p => "\n" ++ p.1 ++ " = " ++ p.2) ++ "\n"

/-- `d` with every environment *value* and the client secret *value* erased, keeping their names. -/
def eraseSecretValues (d : Def) : Def :=
  { d with env := d.env.map (fun p => (p.1, "")), clientSecret := d.clientSecret.map fun p => (p.1, "") }

inductive Outcome where
  /-- A refusal: reason code, `needsYou` action and the untouched policy text. -/
  | refused (code action policy : String)
  /-- A capture: new policy text, change summaries and the values sent to the store. -/
  | captured (policy : String) (changes : List String) (stored : List (String × String))
deriving Repr, DecidableEq

/-- The `why` of the first refusal check (`src/capture.ts:121`). -/
def whyInline : String := "a credential in its command, url or args"

/-- The `why` of the second refusal check (`src/capture.ts:122`). -/
def whyNative : String := "a credential in its native settings"

/-- Which check refused the definition, as `toDef` orders them (`src/capture.ts:121-122`). -/
def refusalWhy (d : Def) : Option String :=
  if inlineCred d then some whyInline else if nativeCred d then some whyNative else none

/-- The `needsYou` action of a refusal (`src/capture.ts:297-299`, `src/importer.ts:164-166`): fixed text
around the item name and the `why`. The agent label and the file name the code also prints are fixed
per source and left out. -/
def refusalAction (item why : String) : String :=
  "mcp:" ++ item ++ " has " ++ why ++ ". Move the value into an "
  ++ "environment variable, reference the variable name under [mcp." ++ item
  ++ "] env in the policy, then sync again."

def captureSummary (item : String) : String :=
  "Defined mcp:" ++ item ++ " in the policy from the agent's config"

/-- `capture` (`src/capture.ts:296-301`) and `importMachine`
(`src/importer.ts:163-168`): a credential-bearing definition is refused and
nothing is written; otherwise the definition is written with its env and client
secret *names*, and their values go to the store. -/
def capture (policyText item : String) (d : Def) : Outcome :=
  match refusalWhy d with
  | some why => .refused "capture_secret_inline" (refusalAction item why) policyText
  | none => .captured (policyText ++ defBlock item d) [captureSummary item] (d.env ++ d.clientSecret.toList)

def Outcome.text : Outcome → String
  | .refused _ _ p => p
  | .captured p _ _ => p

def Outcome.changes : Outcome → List String
  | .refused .. => []
  | .captured _ c _ => c

def Outcome.stored : Outcome → List (String × String)
  | .refused .. => []
  | .captured _ _ s => s

/-- The public sinks of one stage: the written policy text, the printed changes,
and the `needsYou` code and action.  `stored` is not a public sink. -/
def Outcome.sinks : Outcome → List String
  | .refused code action _ => [code, action]
  | .captured p c _ => p :: c

/-- `safeValue` for a URL (`src/capture.ts:170-177`): the classifier decides, and a
URL that `new URL` cannot read is redacted rather than printed. -/
def safeUrl (u : String) : String :=
  match parseUrl u with
  | none => "[redacted]"
  | some p => if p.cred then "[redacted]" else u

/-! ## Redaction names (`src/redact.ts:7-8`) -/

/-- The words of `REDACTED_WORD` (`src/redact.ts:7`): `CREDENTIAL_WORDS` plus the password synonym
`passwd` and the `sig` of a presigned URL. -/
def redactWords : List String := secretWords ++ ["passwd", "sig"]

/-- `REDACTED_WORD.test`: the name holds one of the words anywhere, in any case. -/
def redactedWord (s : String) : Bool := redactWords.any fun w => mentions w s

/-- `name.split("?")`. -/
def questionParts : List Char → List (List Char)
  | [] => [[]]
  | c :: cs =>
    match questionParts cs with
    | [] => [[c]]
    | p :: ps => if c = '?' then [] :: p :: ps else (c :: p) :: ps

/-- `redactedName` (`src/redact.ts:8`): the name holds one of the redactor's words, or the classifier
marks one of its `?`-separated parts. -/
def redactName (s : String) : Bool :=
  redactedWord s || (questionParts s.toList).any fun p => credentialName (String.ofList p)

/- The short names match as whole words only, so an ordinary name that holds one stays readable. -/
#guard ["pat", "PAT", "pwd", "passwd", "bearer", "my_pat", "userPat", "dbpasswd", "X-Amz-Signature",
  "/callback?pat", "1?pat"].all redactName
#guard ["path", "pattern", "dispatch", "bearers", "a?path"].all fun k => !redactName k

/-- A parameter name as the second pass reads it: `[^=&;#\s]*`, so no `=`, `&`,
`;`, `#` or whitespace. -/
def isParamName (k : String) : Bool :=
  k.toList.all fun c => !c.isWhitespace && c ≠ '&' && c ≠ ';' && c ≠ '#'

/-- The second pass (`PARAM`, `src/redact.ts:9`, `:37`) masks a parameter when its name is a well-formed
redaction name. -/
def maskableName (k : String) : Bool := redactName k && isParamName k

private theorem containsL_iff (needle : List Char) : ∀ (hay : List Char),
    containsL needle hay = true ↔ needle <:+: hay
  | [] => by
    simp only [containsL, List.isPrefixOf_iff_prefix]
    constructor
    · rintro ⟨t, ht⟩
      exact ⟨[], t, by simpa using ht⟩
    · rintro ⟨s, t, hst⟩
      have h1 : s = [] ∧ needle = [] ∧ t = [] := by simpa [List.append_eq_nil_iff, and_assoc] using hst
      exact ⟨[], by simp [h1.2.1]⟩
  | c :: cs => by
    simp only [containsL, Bool.or_eq_true, List.isPrefixOf_iff_prefix, containsL_iff needle cs]
    constructor
    · rintro (⟨t, ht⟩ | ⟨s, t, hst⟩)
      · exact ⟨[], t, by simpa using ht⟩
      · exact ⟨c :: s, t, by simp [← hst]⟩
    · rintro ⟨s, t, hst⟩
      cases s with
      | nil => exact Or.inl ⟨t, by simpa using hst⟩
      | cons x s' =>
        have h2 : s' ++ needle ++ t = cs := by
          have := congrArg List.tail hst
          simpa using this
        exact Or.inr ⟨s', t, h2⟩

private theorem infix_trans' {a b c : List Char} (h1 : a <:+: b) (h2 : b <:+: c) : a <:+: c := by
  obtain ⟨s, t, rfl⟩ := h1
  obtain ⟨s', t', rfl⟩ := h2
  exact ⟨s' ++ s, t ++ t', by simp [List.append_assoc]⟩

/-- A name that holds, in any case, a word with a `REDACTED_WORD` in it holds that `REDACTED_WORD` too. -/
private theorem redactedWord_of_infix (c k : String) (hc : redactedWord c = true)
    (hi : lower c <:+: lower k) : redactedWord k = true := by
  simp only [redactedWord, mentions, List.any_eq_true] at hc ⊢
  obtain ⟨r, hr, hrc⟩ := hc
  exact ⟨r, hr, (containsL_iff _ _).mpr (infix_trans' ((containsL_iff _ _).mp hrc) hi)⟩

/-- The first word `nameWords` returns starts the text, and every later word lies inside it. -/
private theorem nameWords_shape : ∀ (cs : List Char),
    ∃ w ws, nameWords cs = w :: ws ∧ w <+: cs ∧ ∀ x ∈ ws, x <:+: cs
  | [] => ⟨[], [], rfl, ⟨[], rfl⟩, by simp⟩
  | c :: cs => by
    obtain ⟨w, ws, hw, ⟨t, ht⟩, hi⟩ := nameWords_shape cs
    have hwi : w <:+: c :: cs := ⟨[c], t, by simp [← ht]⟩
    have hrest : ∀ x ∈ ws, x <:+: c :: cs := by
      intro x hx
      obtain ⟨s, t', hst⟩ := hi x hx
      exact ⟨c :: s, t', by simp [← hst]⟩
    have hall : ∀ x ∈ w :: ws, x <:+: c :: cs := by
      intro x hx
      rcases List.mem_cons.mp hx with rfl | hx
      · exact hwi
      · exact hrest x hx
    simp only [nameWords, hw]
    by_cases hsep : isNameSep c = true
    · exact ⟨[], w :: ws, by simp [hsep], ⟨c :: cs, rfl⟩, hall⟩
    · by_cases hcamel : (isLowerOrDigit c && (cs.head?.map isUpper).getD false) = true
      · exact ⟨[c], w :: ws, by simp [hsep, hcamel], ⟨cs, rfl⟩, hall⟩
      · exact ⟨c :: w, ws, by simp [hsep, hcamel], ⟨t, by simp [← ht]⟩, hrest⟩

/-- A word of the name that holds no `?` is a word of one of the name's `?`-separated parts. The first
word comes from the first part; the other words come from the rest of the first part or a later part. -/
private theorem questionParts_words : ∀ (cs : List Char),
    ∃ w ws p ps v vs, nameWords cs = w :: ws ∧ questionParts cs = p :: ps ∧ nameWords p = v :: vs ∧
      (p.head? = cs.head? ∨ (p = [] ∧ cs.head? = some '?')) ∧
      ('?' ∉ w → v = w) ∧ ∀ x ∈ ws, '?' ∉ x → x ∈ vs ∨ ∃ q ∈ ps, x ∈ nameWords q
  | [] => ⟨[], [], [], [], [], [], rfl, rfl, rfl, Or.inl rfl, fun _ => rfl, by simp⟩
  | c :: cs => by
    obtain ⟨w, ws, p, ps, v, vs, hw, hp, hv, hhead, hfirst, hrest⟩ := questionParts_words cs
    by_cases hq : c = '?'
    · subst hq
      refine ⟨'?' :: w, ws, [], p :: ps, [], [], ?_, by simp [questionParts, hp], rfl,
        Or.inr ⟨rfl, rfl⟩, by simp, ?_⟩
      · have h1 : isNameSep '?' = false := by decide
        have h2 : isLowerOrDigit '?' = false := by decide
        simp [nameWords, hw, h1, h2]
      · intro x hx hxq
        rcases hrest x hx hxq with h | ⟨q, hq, h⟩
        · exact Or.inr ⟨p, by simp, by simp [hv, h]⟩
        · exact Or.inr ⟨q, by simp [hq], h⟩
    · have hparts : questionParts (c :: cs) = (c :: p) :: ps := by simp [questionParts, hp, hq]
      have hwhole : ∀ x ∈ w :: ws, '?' ∉ x → x ∈ v :: vs ∨ ∃ q ∈ ps, x ∈ nameWords q := by
        intro x hx hxq
        rcases List.mem_cons.mp hx with rfl | hx
        · exact Or.inl (by simp [hfirst hxq])
        · rcases hrest x hx hxq with h | h
          · exact Or.inl (by simp [h])
          · exact Or.inr h
      have hup : (p.head?.map isUpper).getD false = (cs.head?.map isUpper).getD false := by
        rcases hhead with h | ⟨h, h'⟩
        · rw [h]
        · rw [h, h']
          decide
      by_cases hsep : isNameSep c = true
      · exact ⟨[], w :: ws, c :: p, ps, [], v :: vs, by simp [nameWords, hw, hsep], hparts,
          by simp [nameWords, hv, hsep], Or.inl rfl, fun _ => rfl, hwhole⟩
      · by_cases hcamel : (isLowerOrDigit c && (cs.head?.map isUpper).getD false) = true
        · refine ⟨[c], w :: ws, c :: p, ps, [c], v :: vs, ?_, hparts, ?_, Or.inl rfl, fun _ => rfl, hwhole⟩
          · simp only [nameWords, hw, hsep, hcamel, ite_true, ite_false, Bool.false_eq_true]
          · simp only [nameWords, hv, hsep, hup, hcamel, ite_true, ite_false, Bool.false_eq_true]
        · refine ⟨c :: w, ws, c :: p, ps, c :: v, vs, ?_, hparts, ?_, Or.inl rfl, ?_, hrest⟩
          · simp only [nameWords, hw, hsep, hcamel, ite_false, Bool.false_eq_true]
          · simp only [nameWords, hv, hsep, hup, hcamel, ite_false, Bool.false_eq_true]
          · intro h
            rw [hfirst fun h' => h (List.mem_cons_of_mem _ h')]

/-- Every name the classifier treats as a credential is a name the redactor masks (`src/redact.ts:5`:
"a name is masked when the classifier marks it"). -/
theorem redact_covers_classifier (k : String) (h : credentialName k = true) : redactName k = true := by
  have hwords : (wordEndWords ++ authHeaderNames).all redactedWord = true := by decide
  have hcov : ∀ c ∈ wordEndWords ++ authHeaderNames, redactedWord c = true :=
    List.all_eq_true.mp hwords
  have hplain : credentialNameWords.all (fun n => !(lower n).contains '?') = true := by decide
  simp only [credentialName, authHeaderName, Bool.or_eq_true, List.any_eq_true, beq_iff_eq] at h
  simp only [redactName, Bool.or_eq_true]
  rcases h with ⟨a, ha, hka⟩ | ⟨w, hw, hend | ⟨n, hn, hwn⟩⟩
  · exact Or.inl (redactedWord_of_infix a k (hcov a (by simp [ha])) ⟨[], [], by simp [hka]⟩)
  · have hwk : w.map Char.toLower <:+: lower k := by
      obtain ⟨w0, ws, hshape, ⟨t, ht⟩, hi⟩ := nameWords_shape k.toList
      rw [hshape] at hw
      have hin : w <:+: k.toList := by
        rcases List.mem_cons.mp hw with rfl | hw'
        · exact ⟨[], t, by simpa using ht⟩
        · exact hi w hw'
      obtain ⟨s, t', hst⟩ := hin
      exact ⟨s.map Char.toLower, t'.map Char.toLower, by simp [lower, ← hst]⟩
    simp only [credentialWordEnd, List.any_eq_true, Bool.or_eq_true, List.isSuffixOf_iff_suffix] at hend
    obtain ⟨c, hc, hsuf⟩ := hend
    have hcw : lower c <:+: w.map Char.toLower := by
      rcases hsuf with ⟨t, ht⟩ | ⟨t, ht⟩
      · exact ⟨t, [], by simpa using ht⟩
      · exact ⟨t, ['s'], by simpa [List.append_assoc] using ht⟩
    exact Or.inl (redactedWord_of_infix c k (hcov c (by simp [hc])) (infix_trans' hcw hwk))
  · have hnq : '?' ∉ w := by
      intro hmem
      have h1 : '?' ∈ lower n := hwn ▸ List.mem_map.mpr ⟨'?', hmem, by decide⟩
      have h2 := List.all_eq_true.mp hplain n hn
      simp [h1] at h2
    have hpart : ∃ q ∈ questionParts k.toList, w ∈ nameWords q := by
      obtain ⟨w0, ws, p, ps, v, vs, hws, hps, hvs, -, hfirst, hrest⟩ := questionParts_words k.toList
      rw [hws] at hw
      rw [hps]
      rcases List.mem_cons.mp hw with rfl | hw'
      · exact ⟨p, by simp, by simp [hvs, hfirst hnq]⟩
      · rcases hrest w hw' hnq with h | ⟨q, hq, h⟩
        · exact ⟨p, by simp, by simp [hvs, h]⟩
        · exact ⟨q, by simp [hq], h⟩
    obtain ⟨q, hq, hwq⟩ := hpart
    refine Or.inr (List.any_eq_true.mpr ⟨q, hq, ?_⟩)
    simp only [credentialName, Bool.or_eq_true, List.any_eq_true, beq_iff_eq, String.toList_ofList]
    exact Or.inr ⟨w, hwq, Or.inr ⟨n, hn, hwn⟩⟩

/-- The form the second pass uses: a well-formed parameter name the classifier marks
is masked. -/
theorem maskable_covers_classifier (k : String) (h : credentialName k = true)
    (hp : isParamName k = true) : maskableName k = true := by
  unfold maskableName
  rw [redact_covers_classifier k h, hp]
  rfl

/-! ## Redaction of one URL (`src/redact.ts:27-73`) -/

/-- One `&` or `;` part of a query or fragment after `maskParams` (`src/redact.ts:29-31`): a part with a
non-empty redaction name keeps the name and loses the value; any other part is masked whole. -/
def maskPart (p : String) : String :=
  match breakAt '=' p with
  | some (k, _) => if !k.isEmpty && redactName k then k ++ "=[redacted]" else "[redacted]"
  | none => "[redacted]"

/-- A `&`-separated segment: each `;`-separated part in it is masked. -/
def maskSemi (seg : String) : String :=
  String.intercalate ";" ((seg.splitOn ";").map maskPart)

/-- `maskParams` (`src/redact.ts:27-32`): every `&` or `;` part masked, the separators kept. -/
def maskParams (s : String) : String :=
  String.intercalate "&" ((s.splitOn "&").map maskSemi)

/-- A query or a fragment after the first pass (`src/redact.ts:69-70`): an empty one stays empty. -/
def maskComponent (t : String) : String := if t.isEmpty then t else maskParams t

/-- The character class of the opaque-fragment pass: `[A-Za-z0-9._~-]`. -/
def isFragmentChar (c : Char) : Bool :=
  isAsciiLetter c || isAsciiDigit c || c = '.' || c = '_' || c = '~' || c = '-'

/-- The leading run of the opaque-fragment pass is 20 or more characters long and
holds a letter and a digit. -/
def isOpaquePrefix (f : String) : Bool :=
  let run := f.toList.takeWhile isFragmentChar
  run.length ≥ 20 && run.any isAsciiLetter && run.any isAsciiDigit

/-- The third pass (`OPAQUE_FRAGMENT`, `src/redact.ts:10`): an opaque run right after `#` becomes
`[redacted]`; the rest of the fragment stays. After the first pass only a kept parameter name can
start with such a run. -/
def maskOpaquePrefix (f : String) : String :=
  if isOpaquePrefix f then
    "[redacted]" ++ String.ofList (f.toList.dropWhile isFragmentChar)
  else f

/-- The pieces `redactUrl` cuts one `scheme://token` into (`src/redact.ts:48-67`). -/
structure Cut where
  /-- The scheme with its `://`. -/
  scheme : String
  /-- The token's text before the userinfo `@`, when the token has userinfo. -/
  login : Option String
  /-- Host and path: the text up to the first `?` or `#`. -/
  path : String
  query : Option String
  fragment : Option String
  /-- Sentence punctuation at the end, kept outside the mask. -/
  trail : String
deriving Repr, DecidableEq

/-- `SUSPECT_AUTHORITY` (`src/redact.ts:18`): the authority holds an `@`, or a `:` that no `[` comes
before and that something other than digits follows. -/
def suspectAuthority (a : List Char) : Bool :=
  a.contains '@' ||
    (match breakChar ':' a with
     | some (before, after) => !before.contains '[' && !after.all isAsciiDigit
     | none => false)

/-- `SSH_SCHEME` (`src/redact.ts:19`). -/
def sshScheme (scheme : String) : Bool := lower scheme == "ssh://".toList || lower scheme == "git+ssh://".toList

/-- `BARE_LOGIN` (`src/redact.ts:20`). -/
def bareLogin (l : String) : Bool := l.toList.all fun c => c ≠ ':' && c ≠ '/' && c ≠ '?' && c ≠ '#'

/-- A login the redactor keeps: a bare one on an ssh URL (`src/redact.ts:55`). -/
def keptLogin (scheme l : String) : Bool := sshScheme scheme && bareLogin l

/-- `TRAILING_PUNCT` (`src/redact.ts:23`). -/
def isTrailPunct (c : Char) : Bool :=
  c = ',' || c = '.' || c = ';' || c = ':' || c = ')' || c = '!' || c = '?'

/-- The cuts of `src/redact.ts:48-67` on the token after `scheme://`. -/
def cutToken (scheme : String) (token : List Char) : Cut :=
  let authority := token.takeWhile fun c => c ≠ '/' && c ≠ '?' && c ≠ '#'
  let split := if suspectAuthority authority then breakCharLast '@' token else none
  let login := split.map fun p => String.ofList p.1
  let body := match split with
    | some p => p.2
    | none => token
  let path := body.takeWhile fun c => c ≠ '?' && c ≠ '#'
  let rest := body.dropWhile fun c => c ≠ '?' && c ≠ '#'
  let trail := (rest.reverse.takeWhile isTrailPunct).reverse
  let tail := (rest.reverse.dropWhile isTrailPunct).reverse
  let query := match tail with
    | '?' :: q => some (String.ofList (q.takeWhile fun c => c ≠ '#'))
    | _ => none
  let fragment := (breakChar '#' tail).map fun p => String.ofList p.2
  { scheme, login, path := String.ofList path, query, fragment, trail := String.ofList trail }

def Cut.render (c : Cut) : String :=
  c.scheme
  ++ (match c.login with | none => "" | some l => l ++ "@")
  ++ c.path
  ++ (match c.query with | none => "" | some q => "?" ++ q)
  ++ (match c.fragment with | none => "" | some f => "#" ++ f)
  ++ c.trail

/-- The redacted URL: the login masked unless it is a bare ssh login, every part of the query and of
the fragment masked, and an opaque run at the start of the fragment replaced. -/
def Cut.redact (c : Cut) : Cut :=
  { c with
    login := c.login.map fun l => if keptLogin c.scheme l then l else "[redacted]",
    query := c.query.map maskComponent,
    fragment := c.fragment.map fun f => maskOpaquePrefix (maskComponent f) }

def noParamDelim (s : String) : Bool := s.toList.all fun c => c ≠ '&' && c ≠ ';'

/-- The URLs on which the three passes of `redactUrl` reduce to `Cut.redact`: no trailing punctuation,
no `&` or `;` in the path or in a kept login (the second pass reads a parameter there), and no second
`#` in the fragment (the third pass reads a run there). -/
def Cut.modelled (c : Cut) : Bool :=
  c.trail.isEmpty && noParamDelim c.path
    && (match c.login with
        | some l => !keptLogin c.scheme l || noParamDelim l
        | none => true)
    && (match c.fragment with
        | some f => !f.toList.contains '#'
        | none => true)

/-- Text none of the three passes can change: no `?`, `&`, `;` or `#`. -/
def plainText (s : String) : Bool := s.toList.all fun c => c ≠ '?' && c ≠ '&' && c ≠ ';' && c ≠ '#'

/-- `redactUrl` (`src/redact.ts:45-73`) on one string: a single URL in the modelled form, or text with no
`://` that no pass can change. `none` is a string outside the model: free text around a URL, or a URL
`Cut.modelled` leaves out. -/
def redactUrl (s : String) : Option String :=
  match breakStr "://" s with
  | none => if plainText s then some s else none
  | some (scheme, rest) =>
    if schemeOk scheme && !rest.toList.any Char.isWhitespace then
      let c := cutToken (scheme ++ "://") rest.toList
      if c.modelled then some c.redact.render else none
    else none

/-! ## `no_leak`

Three facts, one per way a value could reach a public sink. -/

/-- A refusal carries nothing from the definition but which of the two checks refused it: two
definitions the same check refuses produce the same outcome, so none of either definition's
credentials can be in it. -/
theorem refusal_leaks_nothing (policyText item : String) (d₁ d₂ : Def)
    (h₁ : requiresRefusal d₁ = true) (h : refusalWhy d₁ = refusalWhy d₂) :
    capture policyText item d₁ = capture policyText item d₂ := by
  unfold capture
  rw [← h]
  cases hw : refusalWhy d₁ with
  | some why => rfl
  | none =>
    exfalso
    unfold refusalWhy at hw
    simp only [requiresRefusal, Bool.or_eq_true] at h₁
    by_cases hi : inlineCred d₁ = true
    · simp [hi] at hw
    · rcases h₁ with h₁ | h₁
      · exact hi h₁
      · simp [hi, h₁] at hw

/-- The `why` of a refusal is one of two fixed sentences, so it tells the two checks apart and nothing
else. -/
theorem refusal_why_is_fixed (d : Def) (why : String) (h : refusalWhy d = some why) :
    why = whyInline ∨ why = whyNative := by
  unfold refusalWhy at h
  by_cases hi : inlineCred d = true
  · simp [hi] at h
    exact Or.inl h.symm
  · by_cases hn : nativeCred d = true
    · simp [hi, hn] at h
      exact Or.inr h.symm
    · simp [hi, hn] at h

/-- An accepted definition carries no credential value at all. -/
theorem accepted_has_no_credential_values (d : Def) (h : requiresRefusal d = false) :
    credentialValues d = [] := by
  simp only [requiresRefusal, inlineCred, nativeCred, commandCredential, Bool.or_eq_false_iff] at h
  obtain ⟨⟨⟨hurl, hcmd⟩, hargs⟩, hext⟩ := h
  have hc : urlCredsOf d.url = [] := urlCredsOf_nil d.url hurl
  simp only [wordSplits, List.any_cons, List.any_nil, Bool.or_false, Bool.or_eq_false_iff] at hcmd
  have h1 : (wordSplits d.command).flatMap argCreds = [] := by
    simp [wordSplits, argCreds_nil _ hcmd.1, argCreds_nil _ hcmd.2]
  have h2 : argCreds d.args = [] := argCreds_nil _ hargs
  have he : d.extras.flatMap extraCreds = [] := flatMap_extraCreds_nil d.extras hext
  simp [credentialValues, hc, h1, h2, he, marked]

/-- The policy block never depends on an environment value or the client secret value,
so neither can reach the synced policy text. -/
private theorem map_fst_erase (xs : List (String × String)) :
    (xs.map fun p => (p.1, "")).map (fun p => p.1) = xs.map fun p => p.1 := by
  induction xs with
  | nil => rfl
  | cons p rest ih => simp [ih]

private theorem option_map_fst_erase (o : Option (String × String)) :
    (o.map fun p => (p.1, "")).map (fun p => p.1) = o.map fun p => p.1 := by
  cases o <;> rfl

theorem policy_block_ignores_secret_values (item : String) (d : Def) :
    defBlock item d = defBlock item (eraseSecretValues d) := by
  have he : (eraseSecretValues d).env.map (fun p => p.1) = d.env.map fun p => p.1 := map_fst_erase d.env
  have hc : (eraseSecretValues d).clientSecret.map (fun p => p.1) = d.clientSecret.map fun p => p.1 :=
    option_map_fst_erase d.clientSecret
  unfold defBlock
  rw [he, hc]
  rfl

/-- `no_leak`, accepted branch: an accepted definition carries no credential value,
and the policy text it produces is the policy text with every environment value and
the client secret value erased.  Together with `refusal_leaks_nothing` that covers
both outcomes. -/
theorem no_leak (policyText item : String) (d : Def) (h : requiresRefusal d = false) :
    credentialValues d = [] ∧
      (capture policyText item d).text = policyText ++ defBlock item (eraseSecretValues d) := by
  refine ⟨accepted_has_no_credential_values d h, ?_⟩
  have hw : refusalWhy d = none := by
    simp only [requiresRefusal, Bool.or_eq_false_iff] at h
    simp [refusalWhy, h.1, h.2]
  have htext : (capture policyText item d).text = policyText ++ defBlock item d := by
    simp [capture, hw, Outcome.text]
  rw [htext, policy_block_ignores_secret_values]

/-! ## `refusal_is_complete` -/

/-- Every credentialed definition produces the `capture_secret_inline` refusal, with the `why` of the
check that fired. -/
theorem refusal_is_complete (policyText item : String) (d : Def)
    (h : requiresRefusal d = true) :
    ∃ why, refusalWhy d = some why ∧
      capture policyText item d
        = .refused "capture_secret_inline" (refusalAction item why) policyText := by
  unfold capture refusalWhy
  by_cases hi : inlineCred d = true
  · exact ⟨whyInline, by simp [hi], by simp [hi]⟩
  · have hn : nativeCred d = true := by simpa [requiresRefusal, hi] using h
    exact ⟨whyNative, by simp [hi, hn], by simp [hi, hn]⟩

/-- In a refusal the policy text comes back byte for byte and no change is made. -/
theorem refusal_keeps_policy_text (policyText item : String) (d : Def)
    (h : requiresRefusal d = true) :
    (capture policyText item d).text = policyText ∧ (capture policyText item d).changes = [] := by
  obtain ⟨why, -, hc⟩ := refusal_is_complete policyText item d h
  rw [hc]
  simp [Outcome.text, Outcome.changes]

/-- No value of `secrets` is one of `o`'s public sinks (exact values, not substrings,
so this is decidable). -/
def LeakFree (secrets : List String) (o : Outcome) : Prop :=
  ∀ s ∈ secrets, s ∉ o.sinks

instance (secrets : List String) (o : Outcome) : Decidable (LeakFree secrets o) := by
  unfold LeakFree; infer_instance

/-- `no_leak`, refused branch: when the definition is refused, none of its sensitive
values is a public sink.  The two hypotheses are the only way this can fail: a
credential whose text happens to equal the reason code or the whole action
message.  The action is a fixed sentence plus the item name, so the hypotheses
hold unless the item name itself carries a credential. -/
theorem refusal_emits_nothing (policyText item why : String) (d : Def)
    (hw : refusalWhy d = some why)
    (hcode : ∀ s ∈ sensitiveValues d, s ≠ "capture_secret_inline")
    (hact : ∀ s ∈ sensitiveValues d, s ≠ refusalAction item why) :
    LeakFree (sensitiveValues d) (capture policyText item d) := by
  intro s hs hmem
  simp only [capture, hw, Outcome.sinks, List.mem_cons, List.not_mem_nil, or_false] at hmem
  rcases hmem with h1 | h1
  · exact hcode s hs h1
  · exact hact s hs h1

/-! ## `redact_sound`

The structural facts, each for every part or every cut URL. -/

/-- A masked part never carries its value: it is `[redacted]`, or a redaction name followed by
`=[redacted]`. -/
theorem redact_part_shape (p : String) :
    maskPart p = "[redacted]" ∨ ∃ k, redactName k = true ∧ maskPart p = k ++ "=[redacted]" := by
  unfold maskPart
  cases hb : breakAt '=' p with
  | none => exact Or.inl rfl
  | some kv =>
    obtain ⟨k, v⟩ := kv
    by_cases hk : (!k.isEmpty && redactName k) = true
    · have hn : redactName k = true := by
        simp only [Bool.and_eq_true] at hk
        exact hk.2
      exact Or.inr ⟨k, hn, by simp [hk]⟩
    · exact Or.inl (by simp [hk])

/-- A parameter with a redaction name keeps the name and loses the value. -/
theorem redact_query_secret (p k v : String) (hb : breakAt '=' p = some (k, v))
    (hk : k.isEmpty = false) (hn : redactName k = true) :
    maskPart p = k ++ "=[redacted]" := by
  simp [maskPart, hb, hk, hn]

/-- Any other part is masked whole, name included: inside a URL a part with an ordinary name can be
the secret itself. This replaces the old `redact_query_keeps_plain` and `redact_query_names`. -/
theorem redact_query_masks_plain (p : String)
    (h : ∀ k v, breakAt '=' p = some (k, v) → k.isEmpty = true ∨ redactName k = false) :
    maskPart p = "[redacted]" := by
  unfold maskPart
  cases hb : breakAt '=' p with
  | none => rfl
  | some kv =>
    obtain ⟨k, v⟩ := kv
    rcases h k v hb with hk | hk <;> simp [hk]

/-- Userinfo comes back masked, or it is the bare login of an ssh URL, kept as it was. -/
theorem redact_userinfo_parts (c : Cut) (l : String) (h : c.redact.login = some l) :
    l = "[redacted]" ∨ (keptLogin c.scheme l = true ∧ c.login = some l) := by
  simp only [Cut.redact] at h
  cases hl : c.login with
  | none => simp [hl] at h
  | some l0 =>
    simp only [hl, Option.map_some, Option.some.injEq] at h
    by_cases hk : keptLogin c.scheme l0 = true
    · simp only [hk, ite_true] at h
      subst h
      exact Or.inr ⟨hk, rfl⟩
    · simp only [hk] at h
      exact Or.inl h.symm

/-- Outside ssh, any userinfo is masked. -/
theorem redact_userinfo_masks_non_ssh (c : Cut) (l : String) (hl : c.login = some l)
    (hs : sshScheme c.scheme = false) : c.redact.login = some "[redacted]" := by
  simp [Cut.redact, hl, keptLogin, hs]

/-- A non-empty query comes back as its masked parts. -/
theorem redact_query_masks_every_part (c : Cut) (q : String) (h : c.query = some q)
    (hq : q.isEmpty = false) : c.redact.query = some (maskParams q) := by
  simp [Cut.redact, h, maskComponent, hq]

/-- An opaque run at the start of the masked fragment is replaced by `[redacted]`, keeping whatever
follows it. -/
theorem redact_fragment_masks_opaque (c : Cut) (f : String) (h : c.fragment = some f)
    (ho : isOpaquePrefix (maskComponent f) = true) :
    c.redact.fragment
      = some ("[redacted]" ++ String.ofList ((maskComponent f).toList.dropWhile isFragmentChar)) := by
  have hfrag : c.redact.fragment = some (maskOpaquePrefix (maskComponent f)) := by
    simp only [Cut.redact, h, Option.map_some]
  rw [hfrag, maskOpaquePrefix, ite_eq_left ho]

/-- A one-parameter fragment with a redaction name comes back with its value masked and its name kept,
then goes through the opaque-run pass. -/
theorem redact_fragment_masks_secret_param (c : Cut) (f k v : String)
    (h : c.fragment = some f) (hf : f ≠ "")
    (hseg : f.splitOn "&" = [f]) (hsemi : f.splitOn ";" = [f]) (hb : breakAt '=' f = some (k, v))
    (hk : k.isEmpty = false) (hn : redactName k = true) :
    c.redact.fragment = some (maskOpaquePrefix (k ++ "=[redacted]")) := by
  simp [Cut.redact, maskComponent, maskParams, maskSemi, h, hf, hseg, hsemi, maskPart, hb, hk, hn]

/-- Text with no `://` and no `?`, `&`, `;` or `#` is returned unchanged, which keeps plain paths. -/
theorem redact_plain (s : String) (hu : breakStr "://" s = none) (hp : plainText s = true) :
    redactUrl s = some s := by
  simp [redactUrl, hu, hp]

/-! ## `safeValue` -/

theorem safe_url_hides_credential (u : String) (s : Url) (hp : parseUrl u = some s)
    (hc : s.cred = true) : safeUrl u = "[redacted]" := by
  simp [safeUrl, hp, hc]

theorem safe_url_keeps_clean_url (u : String) (s : Url) (hp : parseUrl u = some s)
    (hc : s.cred = false) : safeUrl u = u := by
  simp [safeUrl, hp, hc]

/-! ## `not_vacuous`

Vector corpus. `refused := true` means the pipeline refuses the definition;
`false` means it accepts it. The last column lists values that must not appear
in any public sink. -/

structure Vector where
  label : String
  defn : Def
  refused : Bool
  secrets : List String
deriving Repr

def mk (command : String) (args : List String) : Def :=
  { command := command, args := args, url := none, env := [], clientSecret := none, extras := [] }

/-- A native definition: a url and flattened native keys. -/
def mkNative (extras : List (String × String)) : Def :=
  { command := "", args := [], url := some "https://mcp.example.com/mcp", env := [],
    clientSecret := none, extras := extras }

def fakeToken : String := "ghp_FAKEFAKEFAKEFAKEFAKEFAKE0123456789"

def vectors : List Vector :=
  [ { label := "query token url", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp?api_key=TOKEN123"] },
    { label := "userinfo url", refused := true, secrets := ["pass", "user"],
      defn := mk "npx" ["-y", "mcp-remote", "https://user:pass@mcp.example.com/mcp"] },
    { label := "opaque path url", refused := true, secrets := ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] },
    { label := "fragment token url", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#access_token=TOKEN123"] },
    { label := "20-char opaque path segment", refused := true, secrets := ["abcdefghij1234567890"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/abcdefghij1234567890"] },
    { label := "semicolon fragment param", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#a=1;token=X"] },
    { label := "opaque second fragment part", refused := true, secrets := ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/mcp#abcdef/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] },
    { label := "opaque fragment url", refused := true, secrets := ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/mcp#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] },
    { label := "--header Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header", "Authorization: Bearer TOKEN123"] },
    { label := "-H Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "-H", "Authorization: Bearer TOKEN123"] },
    { label := "--header=Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header=Authorization: Bearer TOKEN123"] },
    { label := "--headers=Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--headers=Authorization: Bearer TOKEN123"] },
    { label := "--header Cookie", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header", "Cookie: session=TOKEN123"] },
    { label := "--header X-Api-Key", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header", "X-Api-Key: TOKEN123"] },
    { label := "--env API_KEY=X", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "srv", "--env", "API_KEY=X"] },
    { label := "-e GITHUB_TOKEN=X", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "srv", "-e", "GITHUB_TOKEN=X"] },
    { label := "positional API_KEY=X", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "srv", "API_KEY=X"] },
    { label := "--api-key=abc", refused := true, secrets := ["abc"],
      defn := mk "npx" ["-y", "srv", "--api-key=abc"] },
    { label := "--cookie=abc", refused := true, secrets := ["abc"],
      defn := mk "npx" ["-y", "srv", "--cookie=abc"] },
    { label := "url field userinfo", refused := true, secrets := ["hunter2"],
      defn := { command := "npx", args := ["-y", "srv"], url := some "https://u:hunter2@h/mcp",
                env := [], clientSecret := none, extras := [] } },
    { label := "clean scoped package", refused := false, secrets := [],
      defn := mk "npx" ["-y", "@scope/server"] },
    { label := "clean remote url", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp"] },
    { label := "non-sensitive header name", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "--header", "X-Trace: on"] },
    { label := "empty header value", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "--header="] },
    { label := "plain fragment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#install"] },
    { label := "19-char path segment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/o/some-repo-name-2024"] },
    { label := "20+ letter-only path segment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/o/some-very-long-repo-name-here"] },
    { label := "fragment parts without an opaque segment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/mcp#abcdef/123456789012345678901234"] },
    { label := "empty fragment param value", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#access_token="] },
    { label := "empty KEY=VALUE value", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "API_KEY="] },
    { label := "non-secret KEY=VALUE", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "-e", "LOG_LEVEL=debug"] },
    { label := "assignment name with a credential word inside", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "-e", "KEYSTORE_PATH=/x", "TOKENIZERS_PARALLELISM=false", "AUTH_MODE=on", "AUTHOR=me"] },
    { label := "env value stays out of the policy", refused := false, secrets := ["sk-live-9f3a2b1c"],
      defn := { command := "npx", args := ["-y", "srv"], url := none,
                env := [("OPENAI_API_KEY", "sk-live-9f3a2b1c")], clientSecret := none, extras := [] } },
    { label := "client secret stays out of the policy", refused := false, secrets := ["cs-live-9f3a2b1c"],
      defn := { command := "", args := [], url := some "https://mcp.slack.com/mcp", env := [],
                clientSecret := some ("SLACK_CLIENT_SECRET", "cs-live-9f3a2b1c"), extras := [] } },
    { label := "native Authorization header", refused := true, secrets := ["TOKEN123"],
      defn := mkNative [("Authorization", "Bearer TOKEN123")] },
    { label := "native token key", refused := true, secrets := ["abc123"],
      defn := mkNative [("bearerToken", "abc123")] },
    { label := "native tool filter", refused := false, secrets := [],
      defn := mkNative [("directTools", "search"), ("excludeTools", "notion-query-data-sources")] },
    -- Word-ending names (`1d9fa72`): a credential word inside a longer word no longer marks a name.
    { label := "flag name with a credential word inside", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "--keystore=abc"] },
    { label := "header name with a credential word inside", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "--header", "X-Tokenizer: on"] },
    { label := "native key with a credential word inside", refused := false, secrets := [],
      defn := mkNative [("searchKeywords", "datadog")] },
    { label := "native camel-case key", refused := true, secrets := ["abc123"],
      defn := mkNative [("apiKey", "abc123")] },
    { label := "plural credential name", refused := true, secrets := ["abc"],
      defn := mk "npx" ["-y", "srv", "--api-keys=abc"] },
    { label := "whole-word passwd", refused := true, secrets := ["abc"],
      defn := mk "npx" ["-y", "srv", "--passwd=abc"] },
    -- The rows of `tests/c1-credentials.test.ts` "C1 credentials the classifier used to miss" (`b26497d`).
    { label := "env assignment in the command", refused := true, secrets := ["sk123"],
      defn := mk "API_KEY=sk123 srv" [] },
    { label := "quoted env assignment in the command", refused := true, secrets := ["abc123"],
      defn := mk "env 'GITHUB_TOKEN=abc123' srv" [] },
    { label := "flag in the command", refused := true, secrets := ["abc123"],
      defn := mk "srv --token abc123" [] },
    { label := "flag in a shell string arg", refused := true, secrets := [fakeToken],
      defn := mk "sh" ["-c", "server --token " ++ fakeToken] },
    { label := "env assignment in a shell string arg", refused := true, secrets := ["abc123"],
      defn := mk "sh" ["-c", "API_KEY=abc123 server"] },
    { label := "--pat flag with a token value", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", "--pat", fakeToken] },
    { label := "positional sk- key", refused := true, secrets := ["sk-live-FAKEFAKEFAKEFAKE0123"],
      defn := mk "npx" ["srv", "sk-live-FAKEFAKEFAKEFAKE0123"] },
    { label := "positional github token", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", fakeToken] },
    { label := "url path that starts with a token prefix", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["mcp-remote", "https://mcp.example.com/sse/" ++ fakeToken] },
    { label := "url path of 32 hex characters", refused := true, secrets := ["0123456789abcdef0123456789abcdef"],
      defn := mk "npx" ["mcp-remote", "https://mcp.example.com/sse/0123456789abcdef0123456789abcdef"] },
    { label := "url path of 20+ letters and digits", refused := true, secrets := ["abcdefghij0123456789xyz"],
      defn := mk "npx" ["mcp-remote", "https://mcp.example.com/sse/abcdefghij0123456789xyz"] },
    { label := "url path of 32+ digits only", refused := true, secrets := ["01234567890123456789012345678901"],
      defn := mk "npx" ["mcp-remote", "https://mcp.example.com/sse/01234567890123456789012345678901"] },
    { label := "url path with a token prefix and a letters-only body", refused := true,
      secrets := ["sk-abcdefghijklmnopqrstuvwx"],
      defn := mk "npx" ["mcp-remote", "https://mcp.example.com/sse/sk-abcdefghijklmnopqrstuvwx"] },
    { label := "letters-only url path", refused := false, secrets := [],
      defn := mk "npx" ["mcp-remote", "https://mcp.example.com/sse/abcdefghijklmnopqrstuvwxyz"] },
    { label := "16-character hex url path", refused := false, secrets := [],
      defn := mk "npx" ["mcp-remote", "https://mcp.example.com/sse/0123456789abcdef"] },
    { label := "plain port flag", refused := false, secrets := [],
      defn := mk "srv" ["--port", "8080"] },
    { label := "shell string without a secret", refused := false, secrets := [],
      defn := mk "sh" ["-c", "server --port 8080"] },
    { label := "package name with a token-like prefix", refused := false, secrets := [],
      defn := mk "npx" ["-y", "sk-learn-mcp"] },
    { label := "command line with a plain flag", refused := false, secrets := [],
      defn := mk "srv --port 8080" [] },
    { label := "quoted windows command path with spaces", refused := false, secrets := [],
      defn := mk "\"C:\\Program Files\\Example Tools\\srv.exe\" --port 8080" [] },
    -- An attached value goes through the same checks as a separate one.
    { label := "token attached to --header", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", "--header=" ++ fakeToken] },
    { label := "token attached to --headers", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", "--headers=" ++ fakeToken] },
    { label := "bearer token attached to --header", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", "--header=Bearer " ++ fakeToken] },
    { label := "token attached to a flag with no name", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", "--=" ++ fakeToken] },
    { label := "url attached to a flag", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["srv", "--url=https://mcp.example.com/mcp?api_key=TOKEN123"] },
    { label := "env assignment attached to a flag", refused := true, secrets := ["abc123"],
      defn := mk "npx" ["srv", "--env=API_KEY=abc123"] },
    { label := "shell string attached to a flag", refused := true, secrets := ["abc123"],
      defn := mk "npx" ["srv", "--exec=server --token abc123"] },
    -- A quoted section attached to other text, which the two word splits read differently.
    { label := "double-quoted token attached to --header in a shell string", refused := true, secrets := [fakeToken],
      defn := mk "sh" ["-c", "server --header=\"Bearer " ++ fakeToken ++ "\""] },
    { label := "double-quoted token attached to --header in the command", refused := true, secrets := [fakeToken],
      defn := mk ("srv --header=\"Bearer " ++ fakeToken ++ "\"") [] },
    { label := "single-quoted header attached to --header in a shell string", refused := true, secrets := ["abc123"],
      defn := mk "sh" ["-c", "server --header='Authorization: Bearer abc123'"] },
    { label := "single-quoted header attached to --header in the command", refused := true, secrets := ["abc123"],
      defn := mk "srv --header='Authorization: Bearer abc123'" [] },
    { label := "flag inside a JSON config arg", refused := true, secrets := ["abc123"],
      defn := mk "npx" ["srv", "--config", "{\"command\":\"server --token abc123\"}"] },
    { label := "flag in a quoted string attached to sh -c", refused := true, secrets := ["abc123"],
      defn := mk "sh" ["-c", "sh -c\"server --token abc123\""] },
    { label := "ordinary quoted header attached to --header in a shell string", refused := false, secrets := [],
      defn := mk "sh" ["-c", "server --header=\"X-Trace: on\""] },
    { label := "ordinary quoted header attached to --header in the command", refused := false, secrets := [],
      defn := mk "srv --header=\"X-Trace: on\"" [] },
    { label := "ordinary header attached to --header", refused := false, secrets := [],
      defn := mk "npx" ["srv", "--header=X-Trace: on"] },
    { label := "--bearer flag", refused := true, secrets := ["abc123"],
      defn := mk "npx" ["srv", "--bearer", "abc123"] },
    { label := "--pat flag", refused := true, secrets := ["abc123"],
      defn := mk "npx" ["srv", "--pat", "abc123"] },
    { label := "--pwd flag", refused := true, secrets := ["abc123"],
      defn := mk "npx" ["srv", "--pwd=abc123"] },
    { label := "native bearer field", refused := true, secrets := ["abc123"],
      defn := mkNative [("bearer", "abc123")] },
    { label := "flag name that starts with pat", refused := false, secrets := [],
      defn := mk "npx" ["srv", "--path", "/tmp"] },
    { label := "token after --header", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", "--header", fakeToken] },
    { label := "bearer token after --header", refused := true, secrets := [fakeToken],
      defn := mk "npx" ["srv", "--header", "Bearer " ++ fakeToken] } ]

def vectorSinks (v : Vector) : List String :=
  (capture "# policy\n" "remote" v.defn).sinks

/-- Every vector's verdict, as the model computes it. -/
def verdicts : List (String × Bool) :=
  vectors.map fun v => (v.label, requiresRefusal v.defn)

/- The model refuses exactly the vectors listed as credential bearing. -/
#guard vectors.all fun v => requiresRefusal v.defn == v.refused

/- No vector's credential appears in any public sink of the pipeline. -/
#guard vectors.all fun v =>
  v.secrets.all fun s => (vectorSinks v).all fun sink => !sink.contains s

/- Accepting is not the same as refusing everything. -/
#guard vectors.any fun v => !v.refused

/- Reach guard: every refused vector really carries a credential value, so the
refusal theorems are not about empty value lists. -/
#guard vectors.all fun v => !v.refused || !(credentialValues v.defn).isEmpty

/- Both refusal checks are reached, and the `why` tells them apart. -/
#guard refusalWhy (mk "npx" ["-y", "srv", "API_KEY=X"]) == some whyInline
#guard refusalWhy (mkNative [("bearerToken", "abc123")]) == some whyNative
#guard capture "" "x" (mk "npx" ["-y", "srv", "API_KEY=X"]) != capture "" "x" (mkNative [("bearerToken", "abc123")])

/- The two splits of a shell string, quotes removed. They agree where every quoted section is a word. -/
#guard wordSplits "env 'GITHUB_TOKEN=abc123' srv"
  == [["env", "GITHUB_TOKEN=abc123", "srv"], ["env", "GITHUB_TOKEN=abc123", "srv"]]
#guard wordSplits "\"C:\\Program Files\\Example Tools\\srv.exe\" --port 8080"
  == [["C:\\Program Files\\Example Tools\\srv.exe", "--port", "8080"],
      ["C:\\Program Files\\Example Tools\\srv.exe", "--port", "8080"]]
#guard wordSplits "a\"b c\" d" == [["a\"b c\"", "d"], ["a\"b", "c\"", "d"]]
#guard wordSplits "--h=\"b c\" d" == [["--h=b c", "d"], ["--h=\"b", "c\"", "d"]]
#guard wordSplits "\"a\"'b c'" == [["\"a\"'b c'"], ["a", "b c"]]
#guard wordSplits "=\"a b\" it's" == [["=\"a b\"", "it's"], ["=\"a", "b\"", "it's"]]
#guard wordSplits "" == [[], []]

/- The words of a name. -/
#guard (nameWords "x-api-key".toList).map String.ofList == ["x", "api", "key"]
#guard (nameWords "searchKeywords".toList).map String.ofList == ["search", "Keywords"]
#guard (nameWords "bearerToken".toList).map String.ofList == ["bearer", "Token"]
#guard credentialName "client_secret" && credentialName "X-Authorization" && credentialName "apiKeys"
#guard !credentialName "searchKeywords" && !credentialName "keystore" && !credentialName "author"

/- Reach guard: the model's notion of "sensitive" includes an environment value,
which is the value `no_leak` keeps out of the policy text. -/
#guard (sensitiveValues { command := "npx", args := [], url := none, env := [("OPENAI_API_KEY", "sk-live-9f3a2b1c")], clientSecret := none, extras := [] }).contains "sk-live-9f3a2b1c"

/- Reach guard: a client secret value is sensitive too, and `capture` sends it to the store. -/
#guard (sensitiveValues { command := "", args := [], url := some "https://h/mcp", env := [], clientSecret := some ("C", "cs-1"), extras := [] }).contains "cs-1"
#guard (capture "" "x" { command := "", args := [], url := some "https://h/mcp", env := [], clientSecret := some ("C", "cs-1"), extras := [] }).stored = [("C", "cs-1")]

/- Refusing is not the same as refusing everything: each modelled class is
exercised by a refused vector. -/
#guard ["query token url", "userinfo url", "opaque path url", "fragment token url",
        "opaque fragment url", "--header Authorization", "-H Authorization",
        "--header=Authorization", "--header Cookie", "--header X-Api-Key",
        "--env API_KEY=X", "-e GITHUB_TOKEN=X", "positional API_KEY=X",
        "--api-key=abc", "--cookie=abc", "url field userinfo",
        "--headers=Authorization", "20-char opaque path segment", "native Authorization header",
        "native token key", "env assignment in the command", "flag in the command",
        "flag in a shell string arg", "positional github token", "url path of 32 hex characters",
        "url path that starts with a token prefix", "whole-word passwd", "plural credential name",
        "token attached to --header", "shell string attached to a flag", "--bearer flag",
        "double-quoted token attached to --header in the command", "flag inside a JSON config arg",
        "--pat flag", "--pwd flag", "native bearer field"].all fun want =>
  vectors.any fun v => v.label == want && v.refused

/- Redaction corpus: repo URLs and the credential substrings each carries. -/
def redactCorpus : List (String × List String) :=
  [ ("https://probe-user:PROBE_FAKE_TOKEN@127.0.0.1:1/skills.git",
      ["PROBE_FAKE_TOKEN", "probe-user"]),
    ("https://127.0.0.1:1/skills.git?token=PROBE_FAKE_TOKEN", ["PROBE_FAKE_TOKEN"]),
    ("https://ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e@github.com/acme/skills.git",
      ["ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e"]),
    ("https://gitlab.com/acme/skills.git?private_token=glpat-9f3a2b1c4d5e", ["glpat-9f3a2b1c4d5e"]),
    ("https://gitlab.com/acme/skills.git?Token=AbCdEf012345", ["AbCdEf012345"]),
    ("https://h.example.com/acme/skills.git?x=1&api_key=k_9f3a2b1c4d5e&y=2", ["k_9f3a2b1c4d5e"]),
    ("https://h.example.com/acme/skills.git#access_token=gh9f3a2b1c4d5e", ["gh9f3a2b1c4d5e"]),
    ("https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b",
      ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"]),
    ("https://h.example.com/acme/skills.git#a=1&token=X&b=2", ["X"]),
    ("https://h.example.com/acme/skills.git#access_token=9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b",
      ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"]),
    ("https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b&x=1",
      ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"]),
    ("https://h/x.git?cookie=abc", ["abc"]),
    ("https://h/x.git#cookie=abc", ["abc"]),
    ("https://h/x.git#x=1;access_token=T", ["T"]),
    ("https://h/x.git?x=1;access_token=T", ["T"]),
    ("https://h/x.git?a;access_token=T", ["T"]),
    ("https://h/x.git?pat=abc", ["abc"]),
    ("https://h/x.git#x=1&pwd=abc", ["abc"]),
    ("https://h/x.git#bearer=abc", ["abc"]) ]

/-- A string inside the model, redacted; a string outside it comes back as it is, marked. -/
def redacted (s : String) : String := (redactUrl s).getD ("OUTSIDE THE MODEL: " ++ s)

/- Reach guard: every corpus URL is credential bearing to the classifier, so
redaction is asked about real credentials. -/
#guard redactCorpus.all fun p => urlCredentialStr p.1

/- Every corpus URL is inside the model, and no credential substring survives redaction. -/
#guard redactCorpus.all fun p => (redactUrl p.1).isSome
#guard redactCorpus.all fun p => p.2.all fun s => !(redacted p.1).contains s

/- A parameter with a redaction name keeps the name and loses the value; every other part of a query
or fragment is masked whole, an ordinary `name=value` and a bare word included (`2e0cf71`, `9c54334`). -/
#guard redactUrl "https://h.example.com/acme/skills.git#access_token=gh9f3a2b1c4d5e"
  = some "https://h.example.com/acme/skills.git#access_token=[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#a=1&token=X&b=2"
  = some "https://h.example.com/acme/skills.git#[redacted]&token=[redacted]&[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#access_token="
  = some "https://h.example.com/acme/skills.git#access_token=[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#x=1;access_token=gh9f3a2b1c4d5e"
  = some "https://h.example.com/acme/skills.git#[redacted];access_token=[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#a=1&b=2"
  = some "https://h.example.com/acme/skills.git#[redacted]&[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#sig=YWJjZA=="
  = some "https://h.example.com/acme/skills.git#sig=[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#install"
  = some "https://h.example.com/acme/skills.git#[redacted]"
#guard redactUrl "https://h/x.git?cookie=abc"
  = some "https://h/x.git?cookie=[redacted]"
#guard redactUrl "https://h/x.git#cookie=abc"
  = some "https://h/x.git#cookie=[redacted]"
#guard redactUrl "https://h/x.git?page=2"
  = some "https://h/x.git?[redacted]"
#guard redactUrl "https://h/x.git#readme"
  = some "https://h/x.git#[redacted]"
#guard redactUrl "https://h/x.git#x=1;access_token=T"
  = some "https://h/x.git#[redacted];access_token=[redacted]"
#guard redactUrl "https://h/x.git?x=1;access_token=T"
  = some "https://h/x.git?[redacted];access_token=[redacted]"
#guard redactUrl "https://h/x.git?access_token=T;x=1"
  = some "https://h/x.git?access_token=[redacted];[redacted]"
#guard redactUrl "https://h/x.git?a;access_token=T"
  = some "https://h/x.git?[redacted];access_token=[redacted]"
#guard redactUrl "https://h/x.git?token;x=1"
  = some "https://h/x.git?[redacted];[redacted]"
#guard redactUrl "https://h/x.git?x=1;y=2"
  = some "https://h/x.git?[redacted];[redacted]"
#guard redactUrl "https://h/x.git?access_token=T&cookie=abc"
  = some "https://h/x.git?access_token=[redacted]&cookie=[redacted]"
#guard redactUrl "https://h/x.git?a=1&&b=2"
  = some "https://h/x.git?[redacted]&[redacted]&[redacted]"
#guard redactUrl "https://h/x.git?=v"
  = some "https://h/x.git?[redacted]"
#guard redactUrl "https://h.example/x.git?code=abc123#frag456"
  = some "https://h.example/x.git?[redacted]#[redacted]"
#guard redactUrl "https://h.example/x.git?glpat-abcdefghij1234567890"
  = some "https://h.example/x.git?[redacted]"

/- A short credential name is kept as a whole word, after a `?` inside the part too. -/
#guard redactUrl "https://h.example/x?pat=SECRET123"
  = some "https://h.example/x?pat=[redacted]"
#guard redactUrl "https://h/x.git#/callback?pat=abc&path=/tmp"
  = some "https://h/x.git#/callback?pat=[redacted]&[redacted]"

/- The opaque-run pass finds nothing in a masked fragment, except a kept name that is itself an opaque run. -/
#guard redactUrl "https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"
  = some "https://h.example.com/acme/skills.git#[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#access_token=9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"
  = some "https://h.example.com/acme/skills.git#access_token=[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b&x=1"
  = some "https://h.example.com/acme/skills.git#[redacted]&[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git#abcdef/123456789012345678901234"
  = some "https://h.example.com/acme/skills.git#[redacted]"
#guard redactUrl "https://h/x#token1234567890abcdefgh=x"
  = some "https://h/x#[redacted]=[redacted]"

/- Userinfo is masked, to the last `@` where the authority looks like it holds a password with a
delimiter in it; a bare ssh login stays (`b69900d`). -/
#guard redactUrl "https://probe-user:PROBE_FAKE_TOKEN@127.0.0.1:1/skills.git"
  = some "https://[redacted]@127.0.0.1:1/skills.git"
#guard redactUrl "https://ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e@github.com/acme/skills.git"
  = some "https://[redacted]@github.com/acme/skills.git"
#guard redactUrl "https://git@h.example/x.git"
  = some "https://[redacted]@h.example/x.git"
#guard redactUrl "ssh://git@h.example/x.git"
  = some "ssh://git@h.example/x.git"
#guard redactUrl "git+ssh://git@h.example/x.git"
  = some "git+ssh://git@h.example/x.git"
#guard redactUrl "ssh://git:pw5555@h.example/x.git"
  = some "ssh://[redacted]@h.example/x.git"
#guard redactUrl "ssh://git@h.example/x.git?code=abc123"
  = some "ssh://git@h.example/x.git?[redacted]"
#guard redactUrl "https://u:p/SECRET@h.example/x"
  = some "https://[redacted]@h.example/x"
#guard redactUrl "https://u:pSECRET#@h/x"
  = some "https://[redacted]@h/x"
#guard redactUrl "https://u:pSECRET?@h/x"
  = some "https://[redacted]@h/x"
#guard redactUrl "ssh://git:pSECRET/x@h/y"
  = some "ssh://[redacted]@h/y"
#guard redactUrl "https://u:p@ss@h.example/x"
  = some "https://[redacted]@h.example/x"
#guard redactUrl "https://h.example:8443/x.git?code=abc123"
  = some "https://h.example:8443/x.git?[redacted]"

/- The two shapes the production test pins, byte for byte. -/
#guard redactUrl "https://127.0.0.1:1/skills.git?token=PROBE_FAKE_TOKEN"
  = some "https://127.0.0.1:1/skills.git?token=[redacted]"
#guard redactUrl "https://h.example.com/acme/skills.git?token=YWJjZA=="
  = some "https://h.example.com/acme/skills.git?token=[redacted]"

/- A URL with no userinfo, query or fragment, and a plain path, come back unchanged. -/
#guard redactUrl "/Users/x/skills"
  = some "/Users/x/skills"
#guard redactUrl "/local/path/skills.git"
  = some "/local/path/skills.git"
#guard redactUrl "https://github.com/acme/skills.git"
  = some "https://github.com/acme/skills.git"
#guard redactUrl "https://h/x.git#"
  = some "https://h/x.git#"

/- Outside the model: free text around a URL, trailing punctuation, text with no `://` that the
second or third pass can read, and a path, kept login or fragment those passes read again. -/
#guard redactUrl "see https://h/x?a=1, then" = none
#guard redactUrl "https://h/x?a=1." = none
#guard redactUrl "https://h/x?" = none
#guard redactUrl "/local/x?token=S" = none
#guard redactUrl "https://h/x;token=abc/y" = none
#guard redactUrl "https://h/x#a#token=b" = none
#guard redactUrl "ssh://a;key=v@h/x" = none

/-! ## Differential vectors, printed at the top level as the brief asks -/

#eval do
  for v in vectors do
    IO.println s!"VECTOR {v.label} | command={repr v.defn.command} | args={repr v.defn.args} | url={repr v.defn.url} | extras={repr v.defn.extras} | refused={requiresRefusal v.defn} | expected={v.refused}"

/-- Every string of the differential redaction table: the corpus plus the plain
paths and parameter shapes checked against `redactUrl`. -/
def redactStrings : List String :=
  redactCorpus.map (fun p => p.1) ++
    [ "https://h.example.com/acme/skills.git#access_token=gh9f3a2b1c4d5e",
      "https://h.example.com/acme/skills.git#a=1&token=X&b=2",
      "https://h.example.com/acme/skills.git#access_token=",
      "https://h.example.com/acme/skills.git#x=1;access_token=gh9f3a2b1c4d5e",
      "https://h.example.com/acme/skills.git#a=1&b=2",
      "https://h.example.com/acme/skills.git#sig=YWJjZA==",
      "https://h.example.com/acme/skills.git#install",
      "https://h/x.git?cookie=abc",
      "https://h/x.git#cookie=abc",
      "https://h/x.git?page=2",
      "https://h/x.git#readme",
      "https://h/x.git#x=1;access_token=T",
      "https://h/x.git?x=1;access_token=T",
      "https://h/x.git?access_token=T;x=1",
      "https://h/x.git?a;access_token=T",
      "https://h/x.git?token;x=1",
      "https://h/x.git?x=1;y=2",
      "https://h/x.git?access_token=T&cookie=abc",
      "https://h/x.git?a=1&&b=2",
      "https://h/x.git?=v",
      "https://h.example/x.git?code=abc123#frag456",
      "https://h.example/x.git?glpat-abcdefghij1234567890",
      "https://h.example/x?pat=SECRET123",
      "https://h/x.git#/callback?pat=abc&path=/tmp",
      "https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b",
      "https://h.example.com/acme/skills.git#access_token=9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b",
      "https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b&x=1",
      "https://h.example.com/acme/skills.git#abcdef/123456789012345678901234",
      "https://h/x#token1234567890abcdefgh=x",
      "https://probe-user:PROBE_FAKE_TOKEN@127.0.0.1:1/skills.git",
      "https://ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e@github.com/acme/skills.git",
      "https://git@h.example/x.git",
      "ssh://git@h.example/x.git",
      "git+ssh://git@h.example/x.git",
      "ssh://git:pw5555@h.example/x.git",
      "ssh://git@h.example/x.git?code=abc123",
      "https://u:p/SECRET@h.example/x",
      "https://u:pSECRET#@h/x",
      "https://u:pSECRET?@h/x",
      "ssh://git:pSECRET/x@h/y",
      "https://u:p@ss@h.example/x",
      "https://h.example:8443/x.git?code=abc123",
      "https://127.0.0.1:1/skills.git?token=PROBE_FAKE_TOKEN",
      "https://h.example.com/acme/skills.git?token=YWJjZA==",
      "/Users/x/skills",
      "/local/path/skills.git",
      "https://github.com/acme/skills.git",
      "https://h/x.git#" ]

#eval do
  for u in redactStrings do
    match redactUrl u with
    | some out => IO.println s!"REDACT {u} -> {out}"
    | none => IO.println s!"REDACT-OUTSIDE {u}"

end CredentialFlow
