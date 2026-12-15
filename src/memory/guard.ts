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
  /^client_secret.*\.json$/i,
  /^service[-_]?account.*\.json$/i,
];

const mixed = (s: string) => /[A-Za-z]/.test(s) && /\d/.test(s);

// Each pattern names what it found; the matched text is never reported. Every pattern starts at a fixed point and bounds its
// prefix, so a long run of word characters cannot make the scan quadratic.
const CREDENTIAL_TEXT: { what: string; re: RegExp; check?: (m: RegExpExecArray) => boolean }[] = [
  { what: "a private key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/ },
  {
    what: "an access token",
    re: /(?<![A-Za-z0-9_-])(?:sk-|sk_live_|sk_test_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abprse]-|AKIA|ASIA|AIza|npm_|pypi-)([A-Za-z0-9_-]{16,})/,
    check: (m) => mixed(m[1]!),
  },
  {
    what: "a private key in base64",
    re: /LS0tLS1CRUdJTi[A-Za-z0-9+/=]{20,}/,
    check: (m) => /PRIVATE KEY/.test(Buffer.from(m[0].slice(0, 120), "base64").toString("latin1")),
  },
  { what: "a registry login", re: /"(?:auth|identitytoken|registrytoken)"\s*:\s*"[A-Za-z0-9+/=_.-]{8,}"/i },
  { what: "a Kubernetes client key", re: /\bclient-key-data\s*:\s*["']?[A-Za-z0-9+/=]{16,}/ },
  { what: "an npm auth token", re: /(?:^|[\s:])_auth(?:Token)?\s*=\s*["']?[^\s"'$<{]{8,}/m },
  { what: "a JSON web token", re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  {
    what: "a credential assignment",
    re: /(?<![A-Za-z0-9])[A-Za-z0-9_.-]{0,64}(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?([A-Za-z0-9+/_.=-]{16,})/i,
    check: (m) => mixed(m[1]!),
  },
  { what: "a bearer token", re: /\bBearer\s+([A-Za-z0-9._~+/-]{20,})/, check: (m) => mixed(m[1]!) },
  { what: "a password in a URL", re: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]{1,256}:([^\s/@]{6,256})@/i, check: (m) => !/^[<{$]/.test(m[1]!) && /\d/.test(m[1]!) },
];

// Why `rel` must not sync, or null when it may.
export function credentialReason(rel: string, data: Buffer): string | null {
  const dir = credentialDir(rel);
  if (dir !== null) return `it sits in ${dir}, a folder that holds credentials`;
  const name = basename(rel);
  if (!SAMPLE.test(name) && CREDENTIAL_FILES.some((re) => re.test(name))) return "its name marks a credential file";
  const text = data.toString("latin1");
  for (const { what, re, check } of CREDENTIAL_TEXT) {
    // Every match is checked, so a placeholder early in a file cannot hide a real credential after it.
    for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))) {
      if (!check || check(m as RegExpExecArray)) return `it looks like it holds ${what} (line ${text.slice(0, m.index).split("\n").length})`;
    }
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
