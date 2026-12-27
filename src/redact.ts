import { CREDENTIAL_WORDS, credentialName } from "./policy/parse.js";

// Never echo a credential: a URL's userinfo carries a token as often as its password, a query or fragment
// parameter can carry one, and external tools such as git quote the whole URL back in their diagnostics.
// A name is masked when the classifier marks it, or when it holds a credential word, `passwd` or the `sig` of a
// presigned URL anywhere. Short names such as `pat` match as whole words only, so `path` stays readable.
const REDACTED_WORD = new RegExp([...CREDENTIAL_WORDS, "passwd", "sig"].join("|"), "i");
const redactedName = (name: string): boolean => REDACTED_WORD.test(name) || name.split("?").some(credentialName);
const PARAM = /([?&;#]([^=&;#\s]*)=)([^&;#\s]*)/g;
const OPAQUE_FRAGMENT = /#(?=[A-Za-z0-9._~-]*[A-Za-z])(?=[A-Za-z0-9._~-]*[0-9])[A-Za-z0-9._~-]{20,}/g;

// scheme://rest inside free text, taken to the next whitespace. The classifier flags any userinfo, query or
// fragment on a source URL, so the three are masked whole here, not matched by name or shape. Once a query or
// fragment starts, it runs to the next whitespace, so a quote or bracket inside a token cannot end the mask early.
const URL_IN_TEXT = /([a-z][a-z0-9+.-]*:\/\/)(\S*)/gi;
// An authority that already holds an `@`, or a `host:port` whose port is not a number, means the password may
// contain a `/`, `?` or `#`, so the userinfo runs to the last `@` of the token.
const SUSPECT_AUTHORITY = /@|^[^[:]*:(?!\d*$)/;
const SSH_SCHEME = /^(git\+)?ssh:\/\/$/i;
const BARE_LOGIN = /^[^:/?#]*$/;
// Sentence punctuation at the very end of a match is not part of the token; a token that truly ends in one
// of these keeps it visible, which leaks at most that character.
const TRAILING_PUNCT = /[,.;:)!?]+$/;

// `name=[redacted]` keeps a credential-named parameter's name readable. Any other part may itself be the
// secret, so it is masked whole.
const maskParams = (text: string): string =>
  text.split(/([&;])/).map((p) => {
    if (p === "&" || p === ";") return p;
    const eq = p.indexOf("=");
    return eq > 0 && redactedName(p.slice(0, eq)) ? `${p.slice(0, eq + 1)}[redacted]` : "[redacted]";
  }).join("");

// The value of an ordinary parameter may hold a further `?name=value`, so it is searched too.
const maskNamedParams = (text: string): string =>
  text.replace(PARAM, (_m, head: string, name: string, value: string) =>
    head + (redactedName(name) ? "[redacted]" : maskNamedParams(value)));

// A repo given as one command-line argument may hold a literal space, which ends a URL in free text but not
// in the argument; the classifier reads the space as part of the path, so mask it as the same URL.
export const redactRepoArg = (repo: string): string => redactUrl(repo.replace(/\s/g, "%20"));

// Diagnostics receive free text, not a parsed URL, so this is textual: mask each URL's userinfo, query and
// fragment, then the name-based and opaque-fragment patterns for the same parts outside a URL.
export function redactUrl(url: string): string {
  const masked = url
    .replace(URL_IN_TEXT, (_m, scheme: string, token: string) => {
      const end = token.search(/[/?#]/);
      const authority = end < 0 ? token : token.slice(0, end);
      const at = SUSPECT_AUTHORITY.test(authority) ? token.lastIndexOf("@") : -1;
      let login = "";
      let body = token;
      if (at >= 0) {
        // A bare ssh login such as `git@` is the transport's user, not a secret, and keeps a mirror URL runnable.
        login = SSH_SCHEME.test(scheme) && BARE_LOGIN.test(token.slice(0, at)) ? token.slice(0, at) : "[redacted]";
        body = token.slice(at + 1);
      }
      const split = body.search(/[?#]/);
      const path = split < 0 ? body : body.slice(0, split);
      const rest = split < 0 ? "" : body.slice(split);
      const head = scheme + (at >= 0 ? `${login}@` : "") + path;
      if (!rest.startsWith("?") && !rest.startsWith("#")) return head + rest;
      const trail = TRAILING_PUNCT.exec(rest)?.[0] ?? "";
      const tail = rest.slice(0, rest.length - trail.length);
      const hash = tail.indexOf("#");
      const query = tail.startsWith("?") ? tail.slice(1, hash < 0 ? undefined : hash) : undefined;
      const fragment = hash < 0 ? undefined : tail.slice(hash + 1);
      return head +
        (query === undefined ? "" : query ? `?${maskParams(query)}` : "?") +
        (fragment === undefined ? "" : fragment ? `#${maskParams(fragment)}` : "#") + trail;
    });
  return maskNamedParams(masked).replace(OPAQUE_FRAGMENT, "#[redacted]");
}
