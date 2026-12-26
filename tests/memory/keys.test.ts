import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isExcluded, projectKey, projectRoot } from "../../src/memory/keys.js";
import { git, initRepo, tempDir } from "../helpers/git.js";

const ID = "github.com/o/r";

describe("projectKey", () => {
  const home = tempDir();
  const sub = (rel: string) => {
    const dir = join(home, rel);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const repo = (remotes: Record<string, string>) => {
    const dir = initRepo(remotes);
    mkdirSync(join(dir, "pkg"));
    const wt = join(tempDir(), "wt");
    git(dir, "worktree", "add", "-q", wt);
    return { dir, wt };
  };

  it.each([
    ["origin remote", { origin: "git@github.com:o/r.git" }],
    ["only a non-origin remote", { private: "https://github.com/o/r.git" }],
  ])("%s gives the remote identity from any checkout", async (_n, remotes) => {
    const { dir, wt } = repo(remotes);
    for (const where of [dir, join(dir, "pkg"), wt]) {
      expect(await projectKey(await projectRoot(where), home)).toBe(ID);
    }
  });

  it.each([
    ["non-git folder under home", () => sub("code/plain"), "home/code/plain"],
    ["folder outside home", () => tempDir(), null],
    ["home itself", () => home, "home"],
  ])("%s", async (_n, make, expected) => {
    const dir = make();
    expect(await projectKey(await projectRoot(dir), home)).toBe(expected);
  });

  it.each([
    ["C:\\Users\\Tyler Ho\\code\\x", "C:\\Users\\Tyler Ho", "home/code/x"],
    ["c:/users/tyler ho/code/x", "C:\\Users\\Tyler Ho\\", "home/code/x"],
    ["C:\\Users\\Tyler Ho", "C:\\Users\\Tyler Ho", "home"],
    ["D:\\work\\x", "C:\\Users\\Tyler Ho", null],
  ])("windows path %s", async (root, h, expected) => {
    expect(await projectKey(root, h)).toBe(expected);
  });

  it.each([
    ["../../..", "home/code/weird"],
    ["/srv/git/x.git", "home/code/weird"],
    ["file:///srv/git/x.git", "home/code/weird"],
    ["C:\\repos\\x", "home/code/weird"],
    ["ssh://git@host.example:2222/o/r.git", "host.example/o/r"],
  ])("an origin of %s gives a key that stays inside the clone and checks out on Windows", async (url, expected) => {
    const dir = sub("code/weird");
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", url);
    expect(await projectKey(dir, home)).toBe(expected);
    rmSync(join(dir, ".git"), { recursive: true });
  });

  it("projectRoot returns a missing path unchanged", async () => {
    const gone = join(tempDir(), "gone");
    expect(await projectRoot(gone)).toBe(gone);
  });

  it("projectRoot returns a deleted worktree inside a live repo unchanged", async () => {
    const dir = initRepo();
    const wt = join(dir, ".claude", "worktrees", "x");
    git(dir, "worktree", "add", "-q", wt);
    rmSync(wt, { recursive: true, force: true });
    expect(await projectRoot(wt)).toBe(wt);
  });
});

describe("isExcluded", () => {
  const defaults = ["~/.t3/scratch/**", "/tmp/**", "/private/tmp/**", "%TEMP%/**"];
  it.each([
    ["/Users/t/.t3/scratch/a/b", {}, true],
    ["/tmp/x", {}, true],
    ["/private/tmp/x/y", {}, true],
    ["C:\\Users\\t\\AppData\\Local\\Temp\\p", { TEMP: "C:\\Users\\t\\AppData\\Local\\Temp" }, true],
    ["/Users/t/code/x", {}, false],
    ["/Users/t/tmp/x", {}, false],
  ])("%s", (path, extra, expected) => {
    expect(isExcluded(path, defaults, { HOME: "/Users/t", ...extra })).toBe(expected);
  });

  it("%TEMP% also matches the long form of a short or linked temp path", () => {
    const real = tempDir();
    const link = join(tempDir(), "short");
    symlinkSync(real, link);
    expect(isExcluded(join(real, "p"), defaults, { HOME: "/Users/t", TEMP: link })).toBe(true);
  });
});
