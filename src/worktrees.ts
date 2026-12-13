import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { failure, GitError, isNotRepo, runGit, type GitOptions } from "./git.js";
import { indexKey, indexView, tracks } from "./gitindex.js";

async function revParse(dir: string, args: string[], opts?: GitOptions): Promise<string> {
  const full = ["rev-parse", "--path-format=absolute", ...args];
  const r = await runGit(dir, full, opts);
  if (r.status !== 0) throw isNotRepo(r) ? new GitError(`not a git repository: ${dir}`) : failure(full, r);
  return normalize(r.stdout);
}

export const gitPath = async (dir: string, rel: string, opts?: GitOptions) => {
  // Only the paths git keeps in the common dir are settled from disk; any other path is per-worktree.
  const at = answersItself(opts) && IN_COMMON.has(rel) ? layout(dir) : undefined;
  return at ? normalize(join(at.common, rel)) : revParse(dir, ["--git-path", rel], opts);
};

export const commonGitDir = async (dir: string, opts?: GitOptions) => {
  const at = answersItself(opts) ? layout(dir) : undefined;
  return at ? at.common : revParse(dir, ["--git-common-dir"], opts);
};

export async function listWorktrees(repo: string, opts?: GitOptions): Promise<string[]> {
  if (!answersItself(opts)) return gitListWorktrees(repo, opts);
  const at = layout(repo);
  return at ? at.list : gitListWorktrees(repo, opts);
}

// git keeps these paths in the common dir of every worktree, and enplace asks for nothing else (gitrepository-layout(5)).
const IN_COMMON = new Set(["hooks", "info/exclude"]);

// Reading git's files gives git's answer only for the default binary and environment.
const answersItself = (opts?: GitOptions) => (!opts?.bin || opts.bin === "git") && !opts?.env && !opts?.configIdentity;

interface Layout {
  common: string;
  list: string[];
}

function layout(dir: string): Layout | undefined {
  try {
    return readLayout(dir);
  } catch {
    return undefined; // anything unusual, such as a path that cannot be resolved, is git's to answer
  }
}

// Every worktree path and the common dir of the repo holding `dir`, or undefined for a layout git's files do not settle.
function readLayout(dir: string): Layout | undefined {
  const gitDir = findGitDir(dir);
  const common = gitDir && commonDirOf(gitDir);
  if (!common) return undefined;
  const at = realpathSync(common);
  // get_main_worktree: the common dir with a trailing "/.git" removed, so a repo whose git dir is elsewhere reports that dir.
  const main = realpathSync(trimDotGit(at));
  const linked = sortedLinkedWorktrees(at);
  if (!linked) return undefined;
  const list = [main, ...linked.filter((wt) => !wt.prunable).map((wt) => wt.path)];
  return { common: normalize(at), list };
}

// The git dir git discovers from `dir`: a .git directory, a gitdir file, or a bare repo enclosing the path.
function findGitDir(dir: string): string | undefined {
  let at = resolve(dir);
  for (;;) {
    const dotGit = join(at, ".git");
    if (existsSync(dotGit)) {
      const entry = statSync(dotGit);
      if (entry.isDirectory()) return dotGit;
      return entry.isFile() ? gitdirTarget(dotGit) : undefined;
    }
    if (isGitDir(at)) return at;
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

// A git dir git would accept: a linked worktree's own git dir has no objects of its own, so check the common one.
const isGitDir = (at: string) => ["HEAD", "objects", "refs"].every((n) => existsSync(join(at, n)));

function gitdirTarget(entry: string): string | undefined {
  const m = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(readFileSync(entry, "utf8"));
  return m ? pathFrom(entry, m[1]!) : undefined;
}

// A path git wrote beside the file naming it: absolute, or relative to that file's folder.
function pathFrom(file: string, target: string): string | undefined {
  if (!target) return undefined;
  return isAbsolute(target) ? target : resolve(dirname(file), target);
}

// A linked git dir names the common dir in its commondir file; a main one, a submodule and a moved repo are their own.
function commonDirOf(gitDir: string): string | undefined {
  if (!existsSync(join(gitDir, "HEAD"))) return undefined;
  const file = join(gitDir, "commondir");
  const at = existsSync(file) ? pathFrom(file, readFileSync(file, "utf8").split(/\r?\n/)[0]!.trim()) : gitDir;
  return at && isGitDir(at) ? at : undefined;
}

interface Linked {
  path: string;
  prunable: boolean;
}

// worktrees/<name>/gitdir holds the path of that worktree's .git; git drops an entry it cannot read.
function linkedWorktrees(common: string): Linked[] | undefined {
  const root = join(common, "worktrees");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return []; // no linked worktrees
  }
  const out: Linked[] = [];
  for (const name of names.sort()) {
    const at = join(root, name);
    let recorded: string;
    try {
      recorded = readFileSync(join(at, "gitdir"), "utf8");
    } catch {
      continue;
    }
    const dotGit = recorded.replace(/\s+$/, "");
    if (!isAbsolute(dotGit)) return undefined;
    const path = trimDotGit(dotGit);
    // git prunes a worktree whose .git file is gone, unless it was locked with `git worktree lock`.
    if (!existsSync(join(at, "locked")) && !existsSync(dotGit)) {
      out.push({ path, prunable: true });
      continue;
    }
    out.push({ path: realpathSync(path), prunable: false });
  }
  return out;
}

// git sorts with fspathcmp, which folds case only when core.ignorecase is set; the order that flags decides is git's to give.
function sortedLinkedWorktrees(common: string): Linked[] | undefined {
  const linked = linkedWorktrees(common);
  if (!linked) return undefined;
  const bytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const byPath = [...linked].sort((a, b) => bytes(a.path, b.path));
  const byFold = [...linked].sort((a, b) => bytes(a.path.toLowerCase(), b.path.toLowerCase()) || bytes(a.path, b.path));
  return byPath.some((wt, i) => wt !== byFold[i]) ? undefined : byPath;
}

// git writes a worktree's path as its git dir with the trailing "/.git" removed (get_main_worktree, get_linked_worktree).
function trimDotGit(at: string): string {
  const trailing = at.replace(/[\\/]+$/, "");
  return /[\\/]\.git$/.test(trailing) ? trailing.slice(0, -5) : trailing;
}

async function gitListWorktrees(repo: string, opts?: GitOptions): Promise<string[]> {
  const args = ["worktree", "list", "--porcelain"];
  const r = await runGit(repo, args, opts);
  if (isNotRepo(r)) return [];
  if (r.status !== 0) throw failure(args, r);
  const paths: string[] = [];
  for (const block of r.stdout.split(/\r?\n\r?\n/)) {
    let path: string | null = null;
    let prunable = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
    }
    if (path && !prunable) paths.push(normalize(path));
  }
  return paths;
}

export async function trackedPaths(worktree: string, paths: string[]): Promise<Set<string> | null> {
  if (paths.length === 0) return new Set();
  const rels = paths.map((p) => relative(worktree, p).split(sep).join("/"));
  const at = await indexView(worktree);
  const keys = at ? rels.map((r) => indexKey(at, r)) : [];
  if (at && keys.every((k) => k !== null)) return new Set(paths.filter((_, i) => tracks(at.view, keys[i]!)));
  const r = await runGit(worktree, ["--literal-pathspecs", "ls-files", "-z", "--", ...rels]).catch(() => null);
  if (r?.status !== 0) return null;
  const files = r.stdout.split("\0").filter(Boolean);
  return new Set(paths.filter((_, i) => files.some((f) => f === rels[i] || f.startsWith(`${rels[i]}/`))));
}
