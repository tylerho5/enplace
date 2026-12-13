import { memoGitState } from "./git.js";
import { failure, isNotRepo, runGit, type GitOptions } from "./git.js";

export function normalizeRemote(value: string): string {
  const text = value.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(text);
  if (scp && !text.includes("://")) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return text.replace(/\/+$/, "");
    }
    if (!url.hostname) return text.replace(/\/+$/, "");
    host = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return text.replace(/\/+$/, "");
    }
  }
  let repoPath = path.split("/").filter(Boolean).join("/");
  if (repoPath.endsWith(".git")) repoPath = repoPath.slice(0, -4);
  return `${host.toLowerCase()}/${repoPath}`;
}

export function repoIdentity(dir: string, opts?: GitOptions): Promise<string | null> {
  const args = ["config", "--get", "remote.origin.url"];
  const read = async () => {
    const r = await runGit(dir, args, opts);
    if (r.status === 0) return r.stdout ? normalizeRemote(r.stdout) : null;
    if (r.status === 1 || isNotRepo(r)) return null;
    throw failure(args, r);
  };
  // An env or bin the caller chose can make git read another config, so that read goes to git every time.
  return opts?.env || opts?.bin ? read() : memoGitState(dir, "identity", read);
}

export function remoteIdentity(dir: string, opts?: GitOptions): Promise<string | null> {
  const read = async () => {
    const origin = await repoIdentity(dir, opts);
    if (origin) return origin;
    const list = await runGit(dir, ["remote"], opts);
    const first = list.status === 0 ? list.stdout.split(/\r?\n/).find(Boolean) : undefined;
    if (!first) return null;
    const url = await runGit(dir, ["config", "--get", `remote.${first}.url`], opts);
    return url.status === 0 && url.stdout ? normalizeRemote(url.stdout) : null;
  };
  return opts?.env || opts?.bin ? read() : memoGitState(dir, "remote-identity", read);
}

export function repoMatches(pattern: string, identity: string | null): boolean {
  const p = pattern.trim();
  if (p === "*") return true;
  if (identity === null) return false;
  if (!p.includes("*")) return normalizeRemote(p).toLowerCase() === identity.toLowerCase();
  const re = p
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${re}$`, "i").test(identity);
}
