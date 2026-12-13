import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitHookBounded, installGitHooks } from "../src/hooks/git.js";
import type { Launch } from "../src/hooks/launch.js";
import { tempDir } from "./helpers/git.js";
import { gitBin } from "../src/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"];
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = join(tempDir(), "home");
  mkdirSync(home, { recursive: true });
  for (const k of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  writeFileSync(join(home, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const git = (cwd: string, ...args: string[]) => spawnSync(gitBin(), args, { cwd, env: process.env, encoding: "utf8", windowsHide: true }).stdout ?? "";

function library(): void {
  const lib = join(home, "skills");
  mkdirSync(join(lib, "pr"), { recursive: true });
  writeFileSync(join(lib, "pr", "SKILL.md"), "---\nname: pr\ndescription: test\n---\n");
  writeFileSync(join(lib, "enplace.toml"), `[skills]\npr = { repos = ["github.com/o/proj"] }\n`);
  mkdirSync(join(home, ".config", "enplace"), { recursive: true });
  writeFileSync(join(home, ".config", "enplace", "device.toml"), `device = "t"\nrepo = ${JSON.stringify(lib)}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n`);
}

function project(): string {
  const dir = join(home, "code", "proj");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", "git@github.com:o/proj.git");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

const launch = (cli = CLI): Launch => ({ node: process.execPath, cli });

// A lock another run holds: fresh enough that withLock reports busy instead of stealing it.
function holdLock(): void {
  mkdirSync(join(home, ".config", "enplace"), { recursive: true });
  writeFileSync(join(home, ".config", "enplace", "sync.lock"), JSON.stringify({ pid: 999999, host: "x", at: Date.now(), owner: "x" }));
}

describe("git hook wait bound", () => {
  it("does not fall back to unbounded work when its recorded launch is unavailable", async () => {
    library();
    const repo = project();
    holdLock();
    const start = Date.now();
    await gitHookBounded(["0".repeat(40), "x", "1"], repo, process.env, { launch: launch(join(home, "missing-cli.js")) });
    expect(Date.now() - start).toBeLessThan(2_200);
  }, 10_000);

  it("returns within 2.2 s while another run holds the lock", async () => {
    library();
    const repo = project();
    await installGitHooks([repo], launch());
    const wt = join(home, "code", "proj-busy");
    git(repo, "worktree", "add", "-q", "-b", "busy", wt);
    rmSync(join(wt, ".claude/skills/pr"), { force: true });
    rmSync(join(wt, ".agents/skills/pr"), { force: true });
    holdLock();

    const started = Date.now();
    const r = spawnSync("sh", [join(repo, ".git/hooks/post-checkout"), "0".repeat(40), "x", "1"], { cwd: wt, env: process.env, encoding: "utf8" });
    const elapsed = Date.now() - started;
    expect(r.status).toBe(0);
    expect(elapsed).toBeLessThan(2_200);
    expect(existsSync(join(wt, ".claude/skills/pr"))).toBe(false);
    await new Promise((done) => setTimeout(done, 5_500));
  }, 20_000);

  it("still places links before git returns when the lock is free", async () => {
    library();
    const repo = project();
    await installGitHooks([repo], launch());
    const r = spawnSync(gitBin(), ["worktree", "add", "-q", "-b", "feat", join(home, "code", "proj-wt")], { cwd: repo, env: process.env, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(existsSync(join(home, "code", "proj-wt", ".claude/skills/pr"))).toBe(true);
    expect(existsSync(join(home, "code", "proj-wt", ".agents/skills/pr"))).toBe(true);
  }, 20_000);
});
