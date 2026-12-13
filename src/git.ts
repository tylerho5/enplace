import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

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

async function userSshCommand(cwd: string, bin: string): Promise<boolean> {
  const cfg = await run(cwd, ["config", "--get", "core.sshCommand"], bin, 5_000, gitEnv(process.env, false)).catch(() => null);
  return cfg?.status === 0 && !!cfg.stdout;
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
