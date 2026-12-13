import { CREDENTIAL_WORDS } from "./policy/parse.js";

// Never echo a credential: a URL's userinfo carries a token as often as its password, a query or fragment
// parameter can carry one, and external tools such as git quote the whole URL back in their diagnostics.
// The names are the classifier's, plus the password synonym `passwd` and the `sig` of a presigned URL, so a
// name the classifier knows is always masked.
const REDACTED_NAME = `(?:${[...CREDENTIAL_WORDS, "passwd", "sig"].join("|")})`;
const NAME_PARAM = new RegExp(`([?&;#][^=&;#\\s]*${REDACTED_NAME}[^=&;#\\s]*=)[^&;#\\s]*`, "gi");
const CREDENTIAL_NAME = new RegExp(`^[^=]*${REDACTED_NAME}[^=]*$`, "i");
const OPAQUE_FRAGMENT = /#(?=[A-Za-z0-9._~-]*[A-Za-z])(?=[A-Za-z0-9._~-]*[0-9])[A-Za-z0-9._~-]{20,}/g;

// scheme://authority/path?query#fragment inside free text. The classifier flags any userinfo, query or
// fragment on a source URL, so the three are masked whole here, not matched by name or shape. Once a query or
// fragment starts, it runs to the next whitespace, so a quote or bracket inside a token cannot end the mask early.
const URL_IN_TEXT = /([a-z][a-z0-9+.-]*:\/\/)([^/\s?#'"<>]*)([^?#\s'"<>]*)(\S*)/gi;
// Sentence punctuation at the very end of a match is not part of the token; a token that truly ends in one
// of these keeps it visible, which leaks at most that character.
const TRAILING_PUNCT = /[,.;:)!?]+$/;

// `name=[redacted]` keeps a credential-named parameter's name readable. Any other part may itself be the
// secret, so it is masked whole.
const maskParams = (text: string): string =>
  text.split(/([&;])/).map((p) => {
    if (p === "&" || p === ";") return p;
    const eq = p.indexOf("=");
    return eq > 0 && CREDENTIAL_NAME.test(p.slice(0, eq)) ? `${p.slice(0, eq + 1)}[redacted]` : "[redacted]";
  }).join("");

// Diagnostics receive free text, not a parsed URL, so this is textual: mask each URL's userinfo, query and
// fragment, then the name-based and opaque-fragment patterns for the same parts outside a URL.
export function redactUrl(url: string): string {
  return url
    .replace(URL_IN_TEXT, (_m, scheme: string, authority: string, path: string, rest: string) => {
      const head = scheme + authority.replace(/^.*@/, "[redacted]@") + path;
      if (!rest.startsWith("?") && !rest.startsWith("#")) return head + rest;
      const trail = TRAILING_PUNCT.exec(rest)?.[0] ?? "";
      const tail = rest.slice(0, rest.length - trail.length);
      const hash = tail.indexOf("#");
      const query = tail.startsWith("?") ? tail.slice(1, hash < 0 ? undefined : hash) : undefined;
      const fragment = hash < 0 ? undefined : tail.slice(hash + 1);
      return head +
        (query === undefined ? "" : query ? `?${maskParams(query)}` : "?") +
        (fragment === undefined ? "" : fragment ? `#${maskParams(fragment)}` : "#") + trail;
    })
    .replace(NAME_PARAM, "$1[redacted]")
    .replace(OPAQUE_FRAGMENT, "#[redacted]");
}
