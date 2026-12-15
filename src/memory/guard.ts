import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

// Personal files travel through a shared git repo, so a file that looks like it holds a credential stays on this device.
export const MAX_PERSONAL_BYTES = 1024 * 1024;

const SAMPLE = /\.(example|sample|template|dist)$/i;
const CREDENTIAL_FILES: RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars|tfstate)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/i,
  /^(\.|_)?(netrc|npmrc|pypirc|pgpass|git-credentials|htpasswd)$/i,
  /^(credentials|secrets?)(\..+)?$/i,
  /^client_secret.*\.json$/i,
  /^service[-_]?account.*\.json$/i,
];

const mixed = (s: string) => /[A-Za-z]/.test(s) && /\d/.test(s);

// Each pattern names what it found; the matched text is never reported.
const CREDENTIAL_TEXT: { what: string; re: RegExp; check?: (m: RegExpExecArray) => boolean }[] = [
  { what: "a private key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/ },
  {
    what: "an access token",
    re: /(?<![A-Za-z0-9_-])(?:sk-|sk_live_|sk_test_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abprse]-|AKIA|ASIA|AIza|npm_|pypi-)([A-Za-z0-9_-]{16,})/,
    check: (m) => mixed(m[1]!),
  },
  { what: "a JSON web token", re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  {
    what: "a credential assignment",
    re: /(?<![A-Za-z0-9])[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?([A-Za-z0-9+/_.=-]{16,})/i,
    check: (m) => mixed(m[1]!),
  },
  { what: "a bearer token", re: /\bBearer\s+([A-Za-z0-9._~+/-]{20,})/, check: (m) => mixed(m[1]!) },
  { what: "a password in a URL", re: /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:([^\s/@]{6,})@/i, check: (m) => !/^[<{$]/.test(m[1]!) && /\d/.test(m[1]!) },
];

// Why `rel` must not sync, or null when it may.
export function credentialReason(rel: string, data: Buffer): string | null {
  const name = basename(rel);
  if (!SAMPLE.test(name) && CREDENTIAL_FILES.some((re) => re.test(name))) return "its name marks a credential file";
  const text = data.toString("latin1");
  for (const { what, re, check } of CREDENTIAL_TEXT) {
    const m = re.exec(text);
    if (m && (!check || check(m))) return `it looks like it holds ${what} (line ${text.slice(0, m.index).split("\n").length})`;
  }
  return null;
}

const verdicts = new Map<string, { size: number; mtimeMs: number; reason: string | null }>();

// The guard re-reads a file only after its size or mtime changes, since discovery runs on every poll.
export function heldReason(file: string, rel: string): string | null {
  let st;
  try {
    st = statSync(file);
  } catch {
    return null;
  }
  const hit = verdicts.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.reason;
  let reason: string | null;
  if (st.size > MAX_PERSONAL_BYTES) reason = `it is larger than ${MAX_PERSONAL_BYTES / 1024 / 1024} MiB`;
  else {
    try {
      reason = credentialReason(rel, readFileSync(file));
    } catch {
      return "it could not be read";
    }
  }
  verdicts.set(file, { size: st.size, mtimeMs: st.mtimeMs, reason });
  return reason;
}
