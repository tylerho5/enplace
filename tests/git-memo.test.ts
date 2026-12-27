import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkoutAt } from "../src/device.js";
import { repoIdentity } from "../src/identity.js";
import { commitLocal, upstreamRef } from "../src/repo.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

afterEach(() => {
  delete process.env.GIT_TRACE2_EVENT;
});

// The git subcommands a traced block started, in order.
async function traced(fn: () => Promise<unknown>): Promise<string[]> {
  const trace = join(tempDir(), "trace.json");
  process.env.GIT_TRACE2_EVENT = trace;
  await fn();
  delete process.env.GIT_TRACE2_EVENT;
  if (!existsSync(trace)) return [];
  return readFileSync(trace, "utf8").split("\n").filter((l) => l.includes('"event":"start"'))
    .map((l) => (JSON.parse(l) as { argv: string[] }).argv.slice(1).filter((a) => !a.startsWith("-"))[0] ?? "");
}

describe("git memo", () => {
  it("reads an unchanged checkout once", async () => {
    const repo = initRepo({ origin: "git@github.com:o/app.git" });
    const started = await traced(async () => {
      for (let i = 0; i < 3; i++) expect((await checkoutAt(repo)).identity).toBe("github.com/o/app");
    });
    // The worktree list is read from git's files, so the identity read is the one launch a checkout read still starts.
    expect(started).toEqual(["config"]);
  });

  // The cache keys on the git files, so a write through the git binary, not runGit, still lands.
  it("sees a write a plain git process makes on the next read", async () => {
    const repo = initRepo({ origin: "git@github.com:o/app.git" });
    expect(await repoIdentity(repo)).toBe("github.com/o/app");
    expect(await upstreamRef(repo)).toBeNull();
    expect((await commitLocal(repo, "none")).commit).toBe(git(repo, "rev-parse", "HEAD"));

    git(repo, "remote", "set-url", "origin", "https://github.com/o/other.git");
    expect(await repoIdentity(repo)).toBe("github.com/o/other");

    git(repo, "commit", "-q", "--allow-empty", "-m", "second");
    expect((await commitLocal(repo, "none")).commit).toBe(git(repo, "rev-parse", "HEAD"));

    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect(await upstreamRef(repo)).toBe("origin/main");
  });

  // Reftable keeps refs in .git/reftable and leaves HEAD a stub, so no file the key stamps changes on a commit.
  it("sees a commit in a reftable repo", async (ctx) => {
    const repo = tempDir();
    try {
      git(repo, "init", "-q", "-b", "main", "--ref-format=reftable");
    } catch {
      ctx.skip();
    }
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    expect((await commitLocal(repo, "none")).commit).toBe(git(repo, "rev-parse", "HEAD"));

    git(repo, "commit", "-q", "--allow-empty", "-m", "second");
    expect((await commitLocal(repo, "none")).commit).toBe(git(repo, "rev-parse", "HEAD"));
  });

  it("sees a repo gain its first remote", async () => {
    const repo = initRepo();
    expect(await repoIdentity(repo)).toBeNull();
    git(repo, "remote", "add", "origin", "git@github.com:o/x.git");
    expect(await repoIdentity(repo)).toBe("github.com/o/x");
  });
});
