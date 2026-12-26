import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commonGitDir, gitPath, listWorktrees } from "../src/worktrees.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

function withWorktree() {
  const repo = initRepo();
  const wt = join(tempDir(), "wt");
  git(repo, "worktree", "add", "-q", "-b", "side", wt);
  return { repo, wt };
}

// git's own worktree list, read the way listWorktrees reads it so only the source of the answer differs.
function gitList(dir: string): string[] {
  const out: string[] = [];
  for (const block of git(dir, "worktree", "list", "--porcelain").split(/\r?\n\r?\n/)) {
    let path: string | null = null;
    let prunable = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line.startsWith("prunable")) prunable = true;
    }
    if (path && !prunable) out.push(path);
  }
  return out;
}

const revParse = (dir: string, ...args: string[]) => git(dir, "rev-parse", "--path-format=absolute", ...args);

async function expectGitAnswers(dir: string) {
  expect(await listWorktrees(dir)).toEqual(gitList(dir));
  expect(await commonGitDir(dir)).toBe(revParse(dir, "--git-common-dir"));
  // "hooks" and "info/exclude" live in the common dir; the rest are per-worktree paths, which git alone settles.
  for (const rel of ["hooks", "info/exclude", "HEAD", "index", "info/sparse-checkout"]) {
    expect(await gitPath(dir, rel)).toBe(revParse(dir, "--git-path", rel));
  }
}

// The git subcommands a traced run started.
function gitStarts(trace: string): string[] {
  if (!existsSync(trace)) return [];
  return readFileSync(trace, "utf8")
    .split("\n")
    .filter((line) => line.includes('"event":"start"'))
    .map((line) => (JSON.parse(line) as { argv: string[] }).argv.slice(1).find((a) => !a.startsWith("-")) ?? "");
}

describe("worktrees", () => {
  it("lists the main checkout and linked worktrees", async () => {
    const { repo, wt } = withWorktree();
    expect((await listWorktrees(repo)).sort()).toEqual([repo, wt].sort());
    expect((await listWorktrees(wt)).sort()).toEqual([repo, wt].sort());
  });

  it("returns an empty list outside a git repo", async () => {
    expect(await listWorktrees(tempDir())).toEqual([]);
  });

  it("worktree exclude resolves to the common dir", async () => {
    const { repo, wt } = withWorktree();
    const expected = join(repo, ".git", "info", "exclude");
    expect(await gitPath(wt, "info/exclude")).toBe(expected);
    expect(await gitPath(repo, "info/exclude")).toBe(expected);
    expect(await commonGitDir(wt)).toBe(join(repo, ".git"));
  });

  it("matches git for two linked worktrees and one whose directory was deleted", async () => {
    const repo = initRepo();
    const base = tempDir();
    const [one, two, gone] = ["one", "two", "gone"].map((n) => join(base, n));
    for (const [name, at] of [["one", one], ["two", two], ["gone", gone]] as const) git(repo, "worktree", "add", "-q", "-b", name, at!);
    rmSync(gone!, { recursive: true, force: true });
    expect(git(repo, "worktree", "list", "--porcelain")).toContain("prunable");

    // The main worktree first, then the rest as git lists them, with the pruned one left out.
    expect(await listWorktrees(repo)).toEqual([repo, one, two]);
    await expectGitAnswers(repo);
    await expectGitAnswers(one!);
  });

  it("matches git for a locked worktree whose directory was deleted", async () => {
    const repo = initRepo();
    const at = join(tempDir(), "locked");
    git(repo, "worktree", "add", "-q", "-b", "locked", at);
    git(repo, "worktree", "lock", "--reason", "held", at);
    rmSync(at, { recursive: true, force: true });
    await expectGitAnswers(repo);
  });

  it("matches git when the git dir sits outside the checkout", async () => {
    const root = tempDir();
    const [moved, repo, wt] = ["moved", "repo", "wt"].map((n) => join(root, n));
    mkdirSync(repo!);
    git(root, "init", "-q", `--separate-git-dir=${moved}`, repo!);
    git(repo!, "commit", "-q", "--allow-empty", "-m", "init");
    git(repo!, "worktree", "add", "-q", "-b", "wt", wt!);
    await expectGitAnswers(repo!);
    await expectGitAnswers(wt!);
  });

  it("matches git for a bare repo", async () => {
    const bare = join(tempDir(), "bare.git");
    git(tempDir(), "clone", "-q", "--bare", initRepo(), bare);
    git(bare, "worktree", "add", "-q", "--detach", join(tempDir(), "detached"));
    await expectGitAnswers(bare);
  });

  it("matches git for a link into a subfolder of another repo", async () => {
    const [outer, inner] = [initRepo(), initRepo()];
    mkdirSync(join(inner, "sub"));
    const link = join(outer, "link");
    symlinkSync(join(inner, "sub"), link, "junction");
    expect(await listWorktrees(link)).toEqual([inner]);
    await expectGitAnswers(link);
  });

  it("starts no git process to read the same worktrees twice", async () => {
    const { repo, wt } = withWorktree();
    const trace = join(tempDir(), "trace.json");
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      await listWorktrees(repo);
      await listWorktrees(wt);
      await commonGitDir(wt);
      await gitPath(wt, "info/exclude");
    } finally {
      delete process.env.GIT_TRACE2_EVENT;
    }
    expect(gitStarts(trace)).toEqual([]);
  });
});
