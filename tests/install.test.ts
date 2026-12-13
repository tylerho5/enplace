import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../src/exec.js";
import { installDevice, type InstallDeps } from "../src/install.js";
import { withLock } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function fixture() {
  const root = tempDir();
  const bare = join(root, "skills.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  writeFileSync(join(seed, "enplace.toml"), "[skills]\npr = {}\n");
  mkdirSync(join(seed, "pr"));
  writeFileSync(join(seed, "pr", "SKILL.md"), "---\nname: pr\ndescription: test\n---\n");
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=s", "-c", "user.email=s@example.com", "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");

  const home = join(root, "home");
  mkdirSync(join(home, "code", "proj"), { recursive: true });
  git(join(home, "code", "proj"), "init", "-q", "-b", "main");
  for (const k of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  writeFileSync(join(home, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  const calls: string[][] = [];
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: 0, stdout: "", stderr: "" };
  };
  const deps: InstallDeps = {
    run, env: process.env, cwd: home, getSecret: async () => null, setSecret: async () => undefined,
    managedSettingsFile: join(home, "managed-settings.json"), platform: "darwin", hostname: "testbox", uid: 501,
    launch: { node: process.execPath, cli: "/opt/enplace/dist/cli.js" },
  };
  return { bare, home, deps, calls };
}

describe("installDevice", () => {
  // A sync saves owned.json under the lock; install's own load and save of it must not interleave with one.
  it("holds the sync lock while it records the services", async () => {
    const { bare, deps } = fixture();
    const tries: unknown[] = [];
    const run = deps.run!;
    deps.run = async (cmd, args, opts) => {
      if (cmd === "launchctl" && args[0] === "bootstrap") tries.push(await withLock(() => "ran"));
      return run(cmd, args, opts);
    };
    await installDevice({ repoUrl: bare, triggers: { timer: true, watch: false, gitHooks: false } }, deps);
    expect(tries.length).toBeGreaterThan(0);
    expect(tries.every((t) => t === "busy")).toBe(true);
  }, 300_000);

  it("install is idempotent", async () => {
    const { bare, home, deps, calls } = fixture();
    const first = await installDevice({ repoUrl: bare, triggers: { timer: true, watch: true, gitHooks: true } }, deps);
    expect(first.needsYou).toEqual([]);
    expect(first.status).toBe("applied");

    const clone = join(home, "skills");
    expect(readFileSync(join(home, ".config/enplace/device.toml"), "utf8")).toBe(
      `device       = "testbox"\nrepo         = ${JSON.stringify(clone)}\nsearch_roots = ["~/code"]\nlink_kind    = "symlink"\n\n[triggers]\ntimer     = true\nwatch     = true\ngit_hooks = true\nserve     = false\n`,
    );
    expect(existsSync(join(home, "code/proj/.git/hooks/post-checkout"))).toBe(true);
    for (const f of [".claude/settings.json", ".codex/hooks.json"]) {
      expect(existsSync(join(home, f)) ? readFileSync(join(home, f), "utf8") : "").not.toContain("SessionStart");
    }
    expect(existsSync(join(home, ".pi/agent/extensions/enplace.js"))).toBe(false);
    expect(existsSync(join(home, "Library/LaunchAgents/com.enplace.sync.plist"))).toBe(true);
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toBe(true);
    expect(existsSync(join(clone, "managing-enplace-config/SKILL.md"))).toBe(true);
    expect(git(bare, "show", "main:enplace.toml")).toContain("skill:managing-enplace-config");
    for (const root of [".claude/skills", ".agents/skills"]) {
      expect(lstatSync(join(home, root, "managing-enplace-config")).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(home, root, "pr")).isSymbolicLink()).toBe(true);
    }

    const head = git(bare, "rev-parse", "main");
    calls.length = 0;
    const second = await installDevice({ repoUrl: bare }, deps);
    expect(second.status).toBe("no_change");
    expect(second.changed).toEqual([]);
    expect(second.needsYou).toEqual([]);
    expect(calls.filter((c) => c[0] === "launchctl" && c[1] !== "print")).toEqual([]);
    expect(git(bare, "rev-parse", "main")).toBe(head);
  }, 30_000);
});
