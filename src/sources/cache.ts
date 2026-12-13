import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { runCommand } from "../exec.js";
import { GitError, runGit, type GitResult } from "../git.js";
import { NAME } from "../name.js";
import { classifyRemote, remoteReasonLine } from "../repo.js";

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA = /^[0-9a-f]{40}$/;
const FETCH_TIMEOUT_MS = 120_000;

export type FetchOutcome =
  | { state: "ok" }
  | { state: "offline"; detail: string }
  | { state: "auth" | "failed"; detail: string };

export interface SkillScan {
  skills: Map<string, string>;
  missingPicks: string[];
  duplicates: string[];
  unsafe: string[];
}

export const sourceCacheDir = () => join(homedir(), ".cache", NAME, "sources");
export const sourceRoot = (alias: string) => join(sourceCacheDir(), alias);
export const pinTree = (alias: string, pin: string) => join(sourceRoot(alias), "pins", pin);
export const bareDir = (alias: string) => join(sourceRoot(alias), "repo.git");

async function git(alias: string, args: string[], timeoutMs?: number): Promise<GitResult | null> {
  try {
    return await runGit(bareDir(alias), args, { timeoutMs });
  } catch {
    return null;
  }
}

export async function fetchSource(alias: string, repo: string, signal?: AbortSignal): Promise<FetchOutcome> {
  const root = sourceRoot(alias);
  const bare = bareDir(alias);
  try {
    let r: GitResult;
    if (existsSync(bare)) {
      const url = await runGit(bare, ["config", "--get", "remote.origin.url"]);
      if (url.stdout !== repo) await runGit(bare, ["remote", "set-url", "origin", repo]);
      const fetch = () => runGit(bare, ["fetch", "--prune", "origin", "+refs/heads/*:refs/heads/*"], { timeoutMs: FETCH_TIMEOUT_MS, signal });
      r = await fetch();
      if (r.status !== 0 && clearLeftoverLocks(bare)) r = await fetch();
    } else {
      mkdirSync(root, { recursive: true });
      r = await runGit(root, ["clone", "--bare", "--quiet", "--", repo, bare], { timeoutMs: FETCH_TIMEOUT_MS, signal });
    }
    if (r.status === 0) return { state: "ok" };
    return outcome(r.stderr);
  } catch (err) {
    return outcome(err instanceof GitError ? err.message : String(err));
  }
}

// A killed git leaves its .lock files behind, and on Windows it gets no chance to remove them. No git that
// enplace runs outlives the fetch timeout, so a lock older than that belongs to a dead process.
function clearLeftoverLocks(bare: string, now = Date.now()): boolean {
  let cleared = false;
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (path !== join(bare, "objects")) walk(path);
      } else if (e.name.endsWith(".lock")) {
        try {
          if (now - statSync(path).mtimeMs < FETCH_TIMEOUT_MS) continue;
          unlinkSync(path);
          cleared = true;
        } catch {
          // gone already, or held open; the fetch reports it
        }
      }
    }
  };
  walk(bare);
  return cleared;
}

function outcome(reason: string): FetchOutcome {
  const kind = classifyRemote(reason);
  const detail = remoteReasonLine(reason);
  if (kind === "push_auth") return { state: "auth", detail };
  return { state: kind === "offline" ? "offline" : "failed", detail };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Pin trees are immutable snapshots; OS write locks stop agents and shell tools from editing them in place.
async function lockPinTree(tree: string, existing = false): Promise<void> {
  try {
    if (process.platform === "win32") {
      const user = userInfo().username;
      if (existing) {
        const check = await runCommand("icacls", [tree]);
        const locked = new RegExp(`${escapeRegExp(user)}:\\(OI\\)\\(CI\\)\\(RX\\)`, "i").test(check.stdout)
          && !new RegExp(`${escapeRegExp(user)}:\\([^\\n]*\\b[FMW]\\b`, "i").test(check.stdout);
        if (check.status === 0 && locked) return;
      }
      const r = await runCommand("icacls", [tree, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)(RX)`, "/grant:r", "SYSTEM:(OI)(CI)(F)", "/Q"]);
      if (r.status !== 0) return;
      return;
    }
    if (existing && (lstatSync(tree).mode & 0o222) === 0) return;
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        const st = lstatSync(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(p);
        else chmodSync(p, st.mode & ~0o222);
      }
      chmodSync(dir, lstatSync(dir).mode & ~0o222);
    };
    walk(tree);
  } catch {
    // Non-fatal on filesystems or environments that reject ACL or mode changes.
  }
}

async function unlockPinTree(tree: string): Promise<void> {
  try {
    if (process.platform === "win32") {
      await runCommand("icacls", [tree, "/reset", "/Q"]);
      return;
    }
    const walk = (dir: string) => {
      chmodSync(dir, lstatSync(dir).mode | 0o700);
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        const st = lstatSync(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(p);
        else chmodSync(p, st.mode | 0o200);
      }
    };
    walk(tree);
  } catch {
    // Best effort before git worktree remove.
  }
}

export async function ensurePinTree(alias: string, pin: string): Promise<string | null> {
  const tree = pinTree(alias, pin);
  if (existsSync(tree)) {
    await lockPinTree(tree, true);
    return tree;
  }
  if (!SHA.test(pin) || !existsSync(bareDir(alias))) return null;
  const has = await git(alias, ["cat-file", "-e", `${pin}^{commit}`]);
  if (has?.status !== 0) return null;
  mkdirSync(join(sourceRoot(alias), "pins"), { recursive: true });
  const added = await git(alias, ["worktree", "add", "--detach", "--quiet", tree, pin], FETCH_TIMEOUT_MS);
  if (added?.status !== 0 || !existsSync(tree)) return null;
  await lockPinTree(tree);
  return tree;
}

export async function refHead(alias: string, ref: string): Promise<string | null> {
  const r = await git(alias, ["rev-parse", "--verify", "--quiet", `refs/heads/${ref}^{commit}`]);
  return r?.status === 0 && SHA.test(r.stdout) ? r.stdout : null;
}

// null when the clone lacks either commit, so ancestry is unknown.
export async function isAncestor(alias: string, ancestor: string, descendant: string): Promise<boolean | null> {
  const r = await git(alias, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return r?.status === 0 ? true : r?.status === 1 ? false : null;
}

export async function commitsBehind(alias: string, pin: string, ref: string): Promise<number | null> {
  if (!SHA.test(pin)) return null;
  const r = await git(alias, ["rev-list", "--count", `${pin}..refs/heads/${ref}`]);
  const n = r?.status === 0 ? Number(r.stdout) : NaN;
  return Number.isInteger(n) ? n : null;
}

const posixPath = (p: string) => p.split(/[\\/]/).filter((s) => s && s !== ".").join("/");

export async function skillDirs(alias: string, rev: string, prefix: string): Promise<string[]> {
  const r = await git(alias, ["ls-tree", "-r", "--name-only", rev]);
  if (r?.status !== 0) return [];
  return r.stdout.split("\n")
    .filter((p) => p.startsWith(prefix) && basename(p) === "SKILL.md" && p.length > prefix.length + "SKILL.md".length)
    .map((p) => p.slice(0, -"/SKILL.md".length));
}

export async function changedSkillFolders(alias: string, pin: string, ref: string, skillsPath: string): Promise<string[]> {
  if (!SHA.test(pin)) return [];
  const sp = posixPath(skillsPath);
  const prefix = sp ? `${sp}/` : "";
  const diff = await git(alias, ["diff", "--name-only", pin, `refs/heads/${ref}`]);
  if (diff?.status !== 0) return [];
  const dirs = new Set([...(await skillDirs(alias, pin, prefix)), ...(await skillDirs(alias, `refs/heads/${ref}`, prefix))]);
  const names = new Set<string>();
  for (const file of diff.stdout.split("\n").filter((p) => p.startsWith(prefix))) {
    const parts = file.split("/");
    for (let i = prefix ? sp.split("/").length + 1 : 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (dirs.has(dir)) {
        names.add(parts[i - 1]!);
        break;
      }
    }
  }
  return [...names].sort();
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== ".git" && e.name !== "node_modules")
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export function scanSkills(tree: string, skillsPath: string, pick?: string[]): SkillScan {
  const found = new Map<string, string[]>();
  const unsafe = new Set<string>();
  const walk = (dir: string) => {
    for (const name of subdirs(dir)) {
      const path = join(dir, name);
      if (existsSync(join(path, "SKILL.md"))) {
        if (!SAFE_NAME.test(name)) unsafe.add(name);
        else found.set(name, [...(found.get(name) ?? []), path]);
      } else {
        walk(path);
      }
    }
  };
  walk(join(tree, ...posixPath(skillsPath).split("/").filter(Boolean)));
  const wanted = (name: string) => !pick || pick.includes(name);
  const skills = new Map<string, string>();
  const duplicates: string[] = [];
  for (const [name, paths] of found) {
    if (paths.length > 1) {
      if (wanted(name)) duplicates.push(name);
    } else if (wanted(name)) {
      skills.set(name, paths[0]!);
    }
  }
  const known = (name: string) => found.has(name) || unsafe.has(name);
  return {
    skills,
    missingPicks: (pick ?? []).filter((n) => !known(n)),
    duplicates,
    unsafe: [...unsafe].filter(wanted),
  };
}

export async function pruneTrees(alias: string, keep: (tree: string) => boolean): Promise<string[]> {
  const pins = join(sourceRoot(alias), "pins");
  if (!existsSync(bareDir(alias))) return [];
  const removed: string[] = [];
  for (const name of subdirs(pins)) {
    const tree = join(pins, name);
    if (keep(tree)) continue;
    await unlockPinTree(tree);
    await git(alias, ["worktree", "remove", "--force", tree]);
    if (!existsSync(tree)) removed.push(tree);
  }
  await git(alias, ["worktree", "prune"]);
  return removed;
}
