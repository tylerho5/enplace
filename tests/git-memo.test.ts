import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkoutAt } from "../src/device.js";
import { runGit, withGitMemo } from "../src/git.js";
import { initRepo, tempDir } from "./helpers/git.js";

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
  it("reads a checkout once per run", async () => {
    const repo = initRepo({ origin: "git@github.com:o/app.git" });
    const started = await traced(() => withGitMemo(async () => {
      for (let i = 0; i < 3; i++) expect((await checkoutAt(repo)).identity).toBe("github.com/o/app");
    }));
    // The worktree list is read from git's files, so the identity read is the one launch a checkout read still starts.
    expect(started).toEqual(["config"]);
  });

  it("reads a checkout again after the run adds a worktree", async () => {
    const repo = initRepo({ origin: "git@github.com:o/app.git" });
    await withGitMemo(async () => {
      expect((await checkoutAt(repo)).worktrees).toHaveLength(1);
      await runGit(repo, ["worktree", "add", "-q", "--detach", join(tempDir(), "wt")]);
      expect((await checkoutAt(repo)).worktrees).toHaveLength(2);
    });
  });

  it("reads a checkout fresh outside a run", async () => {
    const repo = initRepo({ origin: "git@github.com:o/app.git" });
    const started = await traced(async () => {
      await checkoutAt(repo);
      await checkoutAt(repo);
    });
    expect(started).toEqual(["config", "config"]);
  });
});
