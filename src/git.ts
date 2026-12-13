import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export class GitError extends Error {
  constructor(message: string, readonly cause_?: unknown) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitOptions {
  bin?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  configIdentity?: boolean;
  env?: Record<string, string | undefined>;
}

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

const STRIPPED_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];
const IDENTITY_ENV = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];

const NETWORK = new Set(["fetch", "pull", "push", "clone", "ls-remote"]);

export function gitEnv(base: NodeJS.ProcessEnv = process.env, batchSsh = true, configIdentity = false): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of configIdentity ? [...STRIPPED_ENV, ...IDENTITY_ENV] : STRIPPED_ENV) delete env[key];
  env.LC_ALL = "C";
  env.LANGUAGE = "C";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  if (batchSsh && !env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  return env;
}

function run(cwd: string, args: string[], bin: string, timeout: number, env: NodeJS.ProcessEnv, maxBuffer?: number): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, encoding: "utf8", windowsHide: true, timeout, env, ...(maxBuffer ? { maxBuffer } : {}) }, (err, stdout, stderr) => {
      if (!err) return resolve({ status: 0, stdout: stdout.trim(), stderr });
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      if (typeof e.code === "number") return resolve({ status: e.code, stdout: stdout.trim(), stderr });
      const why = e.killed || e.signal ? "timed out" : (e.code ?? e.message);
      reject(new GitError(`git ${args[0] ?? ""} failed: ${why}`, err));
    });
  });
}

// Windows searches every PATH folder for a bare "git" on each spawn, blocking the event loop; look it up once.
let found: { path: string | undefined; bin: string } | undefined;
export function gitBin(platform: NodeJS.Platform = process.platform, path = process.env.PATH): string {
  if (platform === "darwin") return toolchainGit(path);
  if (platform !== "win32") return "git";
  if (found && found.path === path) return found.bin;
  const dirs = (path ?? "").split(";").filter((d) => isAbsolute(d));
  const bin = dirs.flatMap((d) => [".com", ".exe"].map((x) => join(d, `git${x}`))).find((f) => existsSync(f)) ?? "git";
  found = { path, bin };
  return bin;
}

// macOS ships /usr/bin/git as a shim that resolves the developer toolchain on every call, which costs more
// than the git command itself. Resolve the real binary once: a git earlier on PATH wins, else ask xcrun.
let toolchain: { path: string | undefined; bin: string } | undefined;
function toolchainGit(path: string | undefined): string {
  if (toolchain && toolchain.path === path) return toolchain.bin;
  let bin = "git";
  try {
    const first = (path ?? "")
      .split(":")
      .filter((d) => isAbsolute(d))
      .map((d) => join(d, "git"))
      .find((f) => existsSync(f));
    if (first && first !== "/usr/bin/git") bin = first;
    else bin = execFileSync("xcrun", ["--find", "git"], { encoding: "utf8", timeout: 5_000 }).trim() || "git";
  } catch {
    bin = "git";
  }
  toolchain = { path, bin };
  return bin;
}

// Answers git gave once in a run, so repeated reads of the same repo start no new process. Only a run scope holds them.
const memos = new AsyncLocalStorage<Map<string, Promise<unknown>>>();

export function withGitMemo<T>(fn: () => Promise<T>): Promise<T> {
  return memos.getStore() ? fn() : memos.run(new Map(), fn);
}

export function memoGit<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const store = memos.getStore();
  if (!store) return compute();
  let hit = store.get(key) as Promise<T> | undefined;
  if (!hit) {
    hit = compute();
    store.set(key, hit);
    hit.catch(() => store.get(key) === hit && store.delete(key));
  }
  return hit;
}

// A stat is enough to tell whether a file changed: git writes a new file and renames it over, so the inode moves too.
function stamp(path: string): string {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.ino}:${s.mtimeNs}:${s.size}`;
  } catch {
    return "-";
  }
}

// Folders git adds an entry to or drops one from, where the entries themselves carry no content.
function listing(dir: string): string {
  try {
    return `${readdirSync(dir).sort().join(",")}@${stamp(dir)}`;
  } catch {
    return "-";
  }
}

const MAX_REFS = 500;

// A ref keeps its name while its content moves, so a walk of the remote refs stamps each file; over the cap, no key.
function refTree(dir: string, depth = 0): string | null {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return "-";
  }
  const out: string[] = [];
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      const nested = depth < 4 ? refTree(path, depth + 1) : null;
      if (nested === null) return null;
      out.push(nested);
    } else if (e.isFile()) out.push(`${e.name}:${stamp(path)}`);
    if (out.length > MAX_REFS) return null;
  }
  return out.join(",");
}

// The git dir a repo path names: a .git directory, or the gitdir a .git file points at, which a linked worktree has.
function gitDirs(repo: string): { work: string; common: string } | null {
  const dot = join(repo, ".git");
  let st;
  try {
    st = statSync(dot);
  } catch {
    return null;
  }
  if (st.isDirectory()) return { work: dot, common: dot };
  if (!st.isFile()) return null;
  let text: string;
  try {
    text = readFileSync(dot, "utf8");
  } catch {
    return null;
  }
  const m = /^gitdir:\s*(.+)$/m.exec(text);
  if (!m) return null;
  const work = resolve(repo, m[1]!.trim());
  const parent = dirname(work);
  return { work, common: basename(parent) === "worktrees" ? dirname(parent) : work };
}

// What a read of refs and config depends on: HEAD and the ref it names, packed-refs, config, the worktree list, and
// the remote refs a fetch moves. Null where there is no git dir to watch, so callers ask git every time.
export function gitStateKey(repo: string, extra: string[] = []): string | null {
  const dirs = gitDirs(repo);
  if (!dirs) return null;
  let head = "";
  try {
    head = readFileSync(join(dirs.work, "HEAD"), "utf8");
  } catch {
    head = "";
  }
  const ref = /^ref:\s*(\S+)/.exec(head)?.[1];
  const remotes = refTree(join(dirs.common, "refs", "remotes"));
  if (remotes === null) return null;
  return [
    stamp(join(dirs.work, "HEAD")),
    ref ? stamp(join(dirs.common, ref)) : "-",
    stamp(join(dirs.common, "packed-refs")),
    stamp(join(dirs.common, "config")),
    listing(join(dirs.common, "worktrees")),
    remotes,
    ...extra,
  ].join("|");
}

// Answers keyed on gitStateKey rather than on a run scope, so a repeat read outside a sync costs a stat, and a write by
// any process, through runGit or a plain git, changes the key. Only reads that ignore the worktree's files may use it.
const stated = new Map<string, { state: string; value: Promise<unknown> }>();

export function memoGitState<T>(repo: string, label: string, compute: () => Promise<T>, extra: string[] = []): Promise<T> {
  const state = gitStateKey(repo, extra);
  if (state === null) return compute();
  const key = `${label}\0${repo}`;
  const hit = stated.get(key);
  if (hit?.state === state) return hit.value as Promise<T>;
  if (stated.size > 4000) stated.clear();
  const value = compute();
  stated.set(key, { state, value });
  value.catch(() => stated.get(key)?.value === value && stated.delete(key));
  return value;
}

// Commands that change what a memo read: remotes, worktrees, config, and clones of new repos.
function invalidates(args: string[]): boolean {
  const i = args.findIndex((a, n) => !a.startsWith("-") && args[n - 1] !== "-c" && args[n - 1] !== "-C");
  const [cmd, sub] = [args[i], args[i + 1]];
  if (cmd === "clone") return true;
  if (cmd === "worktree") return sub !== "list";
  if (cmd === "remote") return sub !== undefined && !["get-url", "show", "-v"].includes(sub);
  if (cmd === "config") return !args.some((a) => a === "--get" || a === "--get-all" || a === "--list" || a === "-l" || a === "--get-regexp");
  return false;
}

// core.sshCommand reads the global config and the GIT_CONFIG_* env too, so the key carries what they point at.
const sshKeyExtra = () => [
  process.env.HOME ?? "-",
  stamp(process.env.GIT_CONFIG_GLOBAL ?? ""),
  process.env.GIT_CONFIG_COUNT ?? "-",
];

function userSshCommand(cwd: string, bin: string): Promise<boolean> {
  return memoGitState(cwd, `ssh\0${bin}`, async () => {
    const cfg = await run(cwd, ["config", "--get", "core.sshCommand"], bin, 5_000, gitEnv(process.env, false)).catch(() => null);
    return cfg?.status === 0 && !!cfg.stdout;
  }, sshKeyExtra());
}

export async function runGit(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const bin = !opts.bin || opts.bin === "git" ? gitBin() : opts.bin;
  if (invalidates(args)) memos.getStore()?.clear();
  let batchSsh = true;
  if (NETWORK.has(args[0] ?? "") && !process.env.GIT_SSH_COMMAND) {
    batchSsh = !(await memoGit(`ssh\0${bin}\0${cwd}`, () => userSshCommand(cwd, bin)));
  }
  const ssh = opts.env?.GIT_SSH_COMMAND;
  const extra = ssh && batchSsh ? { ...opts.env, GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes` } : opts.env;
  return run(cwd, args, bin, opts.timeoutMs ?? 10_000, gitEnv(extra ? { ...process.env, ...extra } : process.env, batchSsh, opts.configIdentity), opts.maxBuffer);
}

export const isNotRepo = (r: GitResult) => r.status === 128 && /not a git repository/i.test(r.stderr);

export function failure(args: string[], r: GitResult): GitError {
  return new GitError(`git ${args[0] ?? ""} exited ${r.status}: ${r.stderr.trim()}`);
}
