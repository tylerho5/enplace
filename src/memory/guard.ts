import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

// Every synced file travels through a shared git repo, so a file that may hold a credential stays on this device. The guard
// runs for every store and nothing in memory.toml turns it off.
export const MAX_PERSONAL_BYTES = 1024 * 1024;

// Folders whose job is to hold credentials, as path segments that may sit anywhere in a synced path (~/.docker, ~/.config/gh).
const CREDENTIAL_DIRS: string[][] = [
  [".ssh"], [".aws"], [".azure"], [".docker"], [".kube"], [".gnupg"], [".password-store"], [".terraform.d"], [".vault"],
  [".config", "gcloud"], [".config", "gh"], [".config", "hub"], [".config", "op"], [".config", "doctl"], [".config", "helm"],
  [".local", "share", "keyrings"],
  ["appdata", "roaming", "gcloud"], ["appdata", "roaming", "github cli"], ["appdata", "roaming", "microsoft", "credentials"],
  ["appdata", "local", "microsoft", "credentials"], ["appdata", "roaming", "microsoft", "protect"], ["appdata", "roaming", "microsoft", "crypto"],
];

// The credential folder a path is, or sits in, or null. A path that only contains one (~/.config) is not refused, but the
// files under the credential folder are held.
export function credentialDir(rel: string): string | null {
  const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean).map((p) => p.toLowerCase());
  for (const dir of CREDENTIAL_DIRS) {
    for (let i = 0; i + dir.length <= parts.length; i++) {
      if (dir.every((d, j) => parts[i + j] === d)) return parts.slice(0, i + dir.length).join("/");
    }
  }
  return null;
}

const SAMPLE = /\.(example|sample|template|dist)$/i;
const CREDENTIAL_FILES: RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars|tfstate)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/i,
  /^(\.|_)?(netrc|npmrc|pypirc|pgpass|git-credentials|htpasswd|dockercfg|vault-token|boto|s3cfg)$/i,
  /^(kubeconfig|.+\.kubeconfig)$/i,
  /^(credentials|secrets?)(\..+)?$/i,
  /^\.credentials(\..+)?$/i,
  /^(auth|oauth_creds)\.json$/i,
  /^client_secret.*\.json$/i,
  /^service[-_]?account.*\.json$/i,
];

const mixed = (s: string) => /[A-Za-z]/.test(s) && /\d/.test(s);
// A template or variable standing in for a value: <your-key>, {{ secrets.X }}, ${VAR}, $DB_PASSWORD, %VAR%.
const placeholder = (v: string) =>
  /^<[^<>]*>/.test(v) || /^\{\{|^\{[A-Za-z_][\w.]*\}/.test(v) || /^\$(?:\{|\(|[A-Za-z_]+$|[A-Z_][A-Z0-9_]*$)/.test(v) || /^%[A-Za-z_][\w]*%/.test(v)
  || /^(x+|\*+|\.+|changeme|redacted|none|null|true|false)$/i.test(v);
// A value shaped like generated key material: all three letter and digit classes, long hex, or long base64.
const random = (v: string) =>
  (/[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v)) || /^[0-9a-f]{32,}$/i.test(v) || (/^[A-Za-z0-9+/]{32,}={0,2}$/.test(v) && /\d/.test(v));
const decodesToLogin = (v: string) => /^[^\s:]+:\S+$/.test(Buffer.from(v, "base64").toString("latin1"));

// A name that marks its value a password: any letter and a digit or symbol, 8 characters or more.
const PASSWORD_NAME = /passw(?:or)?d|passphrase|pwd|(?:^|[_.-])(?:pass|pw)(?:$|[_.-])/i;
// A name that marks its value a secret when the value is long and mixes letters and digits.
const SECRET_NAME = /tokens?(?![a-z])|secrets?(?![a-z])|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|credential/i;
// Any other name ending in "key" ("key", ANTHROPIC_KEY) only when the value looks generated.
const KEY_NAME = /key$/i;

// A part of a path or URL that looks generated: long, mixing letters and digits, and either very long or without word separators.
const generatedPart = (part: string) => part.length >= 12 && mixed(part) && (part.length >= 24 || !/[-_.]/.test(part));

// A call or subscript on a dotted name, with nothing after it: os.environ["X"], vault.read(path), getpass.getpass(prompt).
const CALL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\([^()[\]]*\)?|\[[^()[\]]*\]?)$/;
const DOTTED = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;
// A part naming where a secret is read from, which is what lets code under a password name count as a reference.
const SOURCE = /pass|secret|env|config|setting|body|param|self|vault|keyring|credential|getpass|option|request/i;
const URL_RE = /^[a-z][a-z0-9+.-]{0,31}:\/\/([^\s/]*)(.*)$/i;

// A value that points at a secret rather than holding one. Generated-looking text and a URL with a login never count. For a
// password name, only a path that starts with a folder separator, or code that names where it reads from, counts.
function isReference(v: string, password: boolean): boolean {
  if (/^arn:/i.test(v)) return true;
  const url = URL_RE.exec(v);
  if (url) return !url[1]!.includes("@") && !url[2]!.split(/[/?#&=;]/).some(generatedPart);
  // Under a name that is not a password, any value that starts with a call is code: rows.filter((r) => r.pass).
  if (!password && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[([]/.test(v)) return !/\d/.test(v);
  if (CALL.test(v) || DOTTED.test(v)) return !/\d/.test(v) && (!password || v.split(/[.([\]]/).some((p) => SOURCE.test(p)));
  const parts = v.split(/[/\\~]/);
  if (parts.some(generatedPart)) return false;
  if (password) return /^(?:\/[^/\s]+\/|~\/|\.\.?\/|[A-Za-z]:[/\\])/.test(v);
  return parts.length > 1 && !random(v.replace(/[/\\~.:_-]/g, ""));
}

const looksLikePassword = (v: string) => v.length >= 8 && /[A-Za-z]/.test(v) && /[^A-Za-z]/.test(v);

// A spaced label ("API key:", "Secret key:") reaches the pattern as a bare "key"; the word before it names what the key is.
const LABEL_WORD = /\b(api|secret|access|private|auth|client|signing|encryption|master)[ \t]+$/i;

function assignmentLooksSecret(name: string, value: string, before = "", quote = ""): boolean {
  const word = /^key$/i.test(name) ? LABEL_WORD.exec(before)?.[1] : undefined;
  if (word !== undefined) name = `${word}_key`;
  const raw = value.replace(/[",;]+$/, "");
  // A closing bracket ends JSON or code ({"password": $DB_PASSWORD}); it is dropped only to recognise a reference.
  const v = raw.replace(/[})\]]+$/, "");
  const password = PASSWORD_NAME.test(name);
  if (placeholder(v) || isReference(v, password)) return false;
  // git's signingkey names a public key id or a public key file.
  if (/^(?:user\.)?signingkey$/i.test(name)) return false;
  // A code-marked snake_case name of three or more words is a test or function name (tests pass: `test_queue_drains`).
  if (password) return looksLikePassword(raw) && !(quote === "`" && /^[a-z]+(?:_[a-z]+){2,}$/.test(raw));
  if (SECRET_NAME.test(name)) return v.length >= 16 && mixed(v);
  return KEY_NAME.test(name) && v.length >= 16 && random(v);
}

// A value on a later line than its label that is no value: a YAML key (password:\n  valueFrom:), or, under a bare "pass", the
// start of a sentence (all hooks must pass:\n.husky/pre-commit runs lint) rather than a line of its own.
function nextLineProse(m: RegExpExecArray): boolean {
  if (!/\n/.test(m[2]!)) return false;
  if (/:$/.test(m[4]!)) return true;
  if (!/^[-.]*pass$/i.test(m[1]!)) return false;
  const end = m.index + m[0].length;
  const rest = m.input.slice(end, end + 256).split("\n")[0]!;
  return !/^["'`,;]*[ \t]*(?:(?:#|\/\/|--|;|\().*)?\r?$/.test(rest);
}

// A password given to a command: any --password flag, and the short flags of tools whose -p or -a takes one.
const CLI_PASSWORD = /(?:--passw(?:or)?d(?:=|\s+)|\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\b[^\n]{0,200}?\s-p(?=[^\s])|\b(?:sshpass|(?:docker|podman|nerdctl|helm\s+registry)\s+login)\b[^\n]{0,200}?\s-p\s+|\bredis-cli\b[^\n]{0,200}?\s-a\s+)["']?([^\s"']{6,256})/;

// Each pattern names what it found; the matched text is never reported. Every pattern starts at a fixed point (a name starts
// where an identifier starts) and bounds its prefix, so a long run of word characters cannot make the scan quadratic.
const CREDENTIAL_TEXT: { what: string; re: RegExp; check?: (m: RegExpExecArray) => boolean }[] = [
  { what: "a private key", re: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY( BLOCK)?-----/ },
  {
    what: "an access token",
    re: /(?<![A-Za-z0-9_-])(?:sk-|sk_live_|sk_test_|rk_live_|rk_test_|whsec_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abprse]-|xapp-|AKIA|ASIA|AIza|npm_|pypi-|AGE-SECRET-KEY-|hvs\.|hvb\.|dop_v1_|doo_v1_|dor_v1_|hf_|GOCSPX-|ya29\.|lin_api_|ntn_|shpat_|shpss_|shpca_|shppa_)([A-Za-z0-9_-]{16,})/,
    check: (m) => mixed(m[1]!),
  },
  {
    what: "a private key in base64",
    re: /LS0tLS1CRUdJTi[A-Za-z0-9+/=]{20,}/,
    check: (m) => /PRIVATE KEY/.test(Buffer.from(m[0].slice(0, 120), "base64").toString("latin1")),
  },
  { what: "a registry login", re: /"(?:auth|identitytoken|registrytoken)"\s*:\s*"([A-Za-z0-9+/=_.-]{8,})"/i, check: (m) => /token"/i.test(m[0]) || decodesToLogin(m[1]!) },
  { what: "a Kubernetes client key", re: /\bclient-key-data\s*:\s*["']?[A-Za-z0-9+/=]{16,}/ },
  { what: "an npm auth token", re: /(?:^|[\s:])_auth(?:Token)?\s*=\s*["']?[^\s"'$<{]{8,}/m },
  { what: "an Azure account key", re: /\b(?:AccountKey|SharedAccessKey)\s*=\s*[A-Za-z0-9+/]{20,}={0,2}/ },
  { what: "a Slack webhook", re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}/ },
  { what: "a JSON web token", re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { what: "a SendGrid key", re: /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,32}\.[A-Za-z0-9_-]{30,}/ },
  { what: "a Mailgun key", re: /(?<![A-Za-z0-9_-])key-[0-9a-f]{32}(?![0-9a-f])/ },
  { what: "a bot token", re: /(?<![A-Za-z0-9])\d{8,10}:AA[A-Za-z0-9_-]{30,}/ },
  { what: "a bot token", re: /(?<![A-Za-z0-9_-])[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/, check: (m) => mixed(m[0]) },
  { what: "a shared access signature", re: /[?&]sig=[A-Za-z0-9%+/=]{20,}/ },
  { what: "a PuTTY private key", re: /PuTTY-User-Key-File-\d/ },
  {
    what: "a login on a command line",
    re: /(?<![A-Za-z0-9-])(?:-u|--user)(?:\s+|=)["']?[^\s:"']{1,128}:([^\s"']{6,256})/,
    check: (m) => !placeholder(m[1]!) && /[A-Za-z]/.test(m[1]!) && /[^A-Za-z]/.test(m[1]!),
  },
  {
    what: "an Authorization header",
    re: /\bAuthorization["']?\s*[:=]\s*["']?(?:Basic|Token|Bearer|Digest|Bot)\s+([A-Za-z0-9+/=._~-]{8,})/i,
    check: (m) => !placeholder(m[1]!) && (mixed(m[1]!) || decodesToLogin(m[1]!)),
  },
  {
    what: "a credential assignment",
    // The name and value may sit in Markdown marks (**Password:** x, `password`: x, Password: `x`), and any whitespace may part
    // them, a line break included (a login pasted from a password manager, a wrapped line).
    re: /(?<![A-Za-z0-9_.-])["'*_`]{0,2}([A-Za-z0-9_.-]{0,192}(?:token|secret|pass(?:word|wd|phrase)?|pwd|pw|key|credentials?)[A-Za-z0-9_.-]{0,32})["'*_`]{0,2}\s{0,128}[:=]["'*_`]{0,2}(\s{0,128})(["'`]?)([^\s"'`]{8,256})/gi,
    check: (m) => !nextLineProse(m) && assignmentLooksSecret(m[1]!, m[4]!, m.input.slice(Math.max(0, m.index - 24), m.index), m[3]!),
  },
  {
    what: "a passphrase",
    re: /(?<![A-Za-z0-9])["']?[A-Za-z0-9_.-]{0,64}(?:passw(?:or)?d|passphrase|pwd)["']?\s*[:=]\s*(?:(["'])([^"'\n]{8,200})\1|([^"'\n]{8,200}))/i,
    check: (m) => {
      const v = (m[2] ?? m[3] ?? "").trim();
      const quoted = m[2] !== undefined;
      // An unquoted line counts only under a passphrase name, where prose is unlikely; a quoted one under any password name.
      return v.split(/\s+/).length >= 3 && !placeholder(v) && (quoted || /passphrase/i.test(m[0]));
    },
  },
  { what: "a password on a command line", re: CLI_PASSWORD, check: (m) => !placeholder(m[1]!) && looksLikePassword(m[1]!) },
  {
    what: "a credential in XML",
    re: /<([A-Za-z0-9_.:-]{0,64}(?:passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key))>\s{0,8}([^<\s]{1,256})\s{0,8}<\/\1>/i,
    check: (m) => assignmentLooksSecret(m[1]!, m[2]!),
  },
  {
    what: "a credential in XML",
    re: /\bkey\s*=\s*["']([A-Za-z0-9_.:-]{1,96})["']\s+value\s*=\s*["']([^"'\s]{1,256})["']/i,
    check: (m) => assignmentLooksSecret(m[1]!, m[2]!),
  },
  {
    // A literal fallback after an environment read: os.getenv("DB_PASSWORD", "x"), config("X", default="x"), process.env.TOKEN || "x",
    // ... or "x", also when a formatter wrapped it onto the next line.
    what: "a credential assignment",
    re: /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,192}(?:token|secret|pass(?:word|wd|phrase)?|pwd|pw|key|credentials?)[A-Za-z0-9_.-]{0,32})["']?[ \t]{0,16}[:=][^\n]{0,128}?(?:\n[^\n]{0,128}?)?(?:,|\|\||\?\?|\bor\b)\s{0,16}(?:default[ \t]{0,4}=[ \t]{0,4})?["']([^"'\n]{8,256})["']/i,
    check: (m) => assignmentLooksSecret(m[1]!, m[2]!),
  },
  { what: "a bearer token", re: /\bBearer\s+([A-Za-z0-9._~+/-]{20,})/, check: (m) => mixed(m[1]!) },
  { what: "a password in a URL", re: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]{0,256}:([^\s/@]{6,256})@/i, check: (m) => !/^[<{$]/.test(m[1]!) && /\d/.test(m[1]!) },
];

// Text as an editor saved it: UTF-16 (PowerShell 5.1's default) is decoded so its credentials match the patterns.
function textOf(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString("utf16le");
  if (data[0] === 0xfe && data[1] === 0xff) return Buffer.from(data.subarray(2)).swap16().toString("utf16le");
  const head = data.subarray(0, 4096);
  let oddZeros = 0;
  for (let i = 1; i < head.length; i += 2) if (head[i] === 0) oddZeros++;
  if (head.length >= 8 && oddZeros > head.length / 4) return data.toString("utf16le");
  // UTF-8 when it decodes cleanly, so a no-break space reads as whitespace; Latin-1 keeps every other byte visible to the patterns.
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return data.toString("latin1");
  }
}

// Why `rel` must not sync, or null when it may.
export function credentialReason(rel: string, data: Buffer): string | null {
  const dir = credentialDir(rel);
  if (dir !== null) return `it sits in ${dir}, a folder that holds credentials`;
  const name = basename(rel);
  if (!SAMPLE.test(name) && CREDENTIAL_FILES.some((re) => re.test(name))) return "its name marks a credential file";
  if (data.length > MAX_PERSONAL_BYTES) return `it is larger than ${MAX_PERSONAL_BYTES / 1024 / 1024} MiB`;
  const text = textOf(data);
  // The patterns read text, so a binary file (an archive, a database, an image) is held: nothing could vouch for it.
  if (text.includes("\u0000")) return "it is not a text file, so the guard cannot check it";
  for (const { what, re, check } of CREDENTIAL_TEXT) {
    const scan = new RegExp(re.source, `${re.flags.replace(/[gd]/g, "")}gd`);
    for (let m = scan.exec(text); m !== null; m = scan.exec(text)) {
      if (!check || check(m)) return `it looks like it holds ${what} (line ${text.slice(0, m.index).split("\n").length})`;
      // A rejected match resumes at its value, so a placeholder cannot hide a credential inside it (?key=<x>&secret=...).
      const value = m.indices?.[m.length - 1]?.[0];
      if (value !== undefined && value > m.index) scan.lastIndex = value;
    }
  }
  return null;
}

// Verdicts keyed on the exact bytes checked, so an edit that keeps a file's size and mtime is still scanned.
const verdicts = new Map<string, string | null>();

// The guard's verdict on bytes about to sync. Callers pass the same buffer they then copy, so nothing unchecked reaches the repo.
export function heldReasonFor(rel: string, data: Buffer): string | null {
  const key = `${rel}\0${createHash("sha256").update(data).digest("hex")}`;
  const hit = verdicts.get(key);
  if (hit !== undefined) return hit;
  const reason = credentialReason(rel, data);
  if (verdicts.size > 10_000) verdicts.clear();
  verdicts.set(key, reason);
  return reason;
}

// The guard's verdict on a file on disk, for previews that do not copy it; null when there is no regular file.
export function heldReason(file: string, rel: string): string | null {
  let st;
  try {
    st = statSync(file);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.size > MAX_PERSONAL_BYTES) return `it is larger than ${MAX_PERSONAL_BYTES / 1024 / 1024} MiB`;
  try {
    return heldReasonFor(rel, readFileSync(file));
  } catch {
    return "it could not be read";
  }
}
