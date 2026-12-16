import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli.js";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { parseMemoryConfig } from "../../src/memory/config.js";
import { memoryInstall } from "../../src/memory/install.js";
import { exitCode } from "../../src/output.js";
import { saveMemoryState, loadMemoryState } from "../../src/memory/state.js";
import { memoryStatus } from "../../src/memory/status.js";
import { withLock } from "../../src/repo.js";
import { saveState, loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let root: string;
let home: string;
let calls: string[][];

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const deviceFile = () => join(home, ".config", NAME, "device.toml");
const codes = (r: { needsYou: { reason_code: string }[] }) => r.needsYou.map((n) => n.reason_code);

const fakeRun: Runner = async (cmd, args) => {
  calls.push([cmd, ...args]);
  return { status: 0, stdout: "", stderr: "" };
};

const deps = () => ({
  run: fakeRun, env: process.env, platform: "darwin" as const, uid: 501,
  launch: { node: process.execPath, cli: "/opt/enplace/dist/cli.js" },
});

function bareRepo(name: string, toml?: string): string {
  const bare = join(root, `${name}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  if (toml !== undefined) {
    const seed = join(root, `${name}-seed`);
    git(root, "clone", "-q", bare, seed);
    git(seed, "checkout", "-q", "-B", "main");
    writeFileSync(join(seed, "memory.toml"), toml);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", "-u", "origin", "main");
  }
  return bare;
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
  home = join(root, "home");
  mkdirSync(join(home, ".claude", "projects"), { recursive: true });
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  put(join(home, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  put(deviceFile(), `device = "box"\nrepo = ${JSON.stringify(join(home, "skills"))}\n`);
  calls = [];
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("memory install", () => {
  it("in remote mode on a fresh repo writes memory.toml, records memory_repo and syncs", async () => {
    const bare = bareRepo("mem");
    const r = await memoryInstall({ repoUrl: bare, dryRun: false }, deps());
    const clone = join(home, "agent-memory");

    const cfg = parseMemoryConfig(readFileSync(join(clone, "memory.toml"), "utf8"));
    expect(cfg.central).toEqual({ kind: "remote", url: bare });
    expect(cfg.devices).toHaveProperty("box");
    expect(cfg.resolver?.timeoutS).toBe(90);
    expect(cfg.resolver?.command[0]).toBe("claude");
    expect(git(bare, "log", "-1", "--format=%an", "main")).toBe("box");
    expect(git(bare, "show", "main:.gitattributes")).toBe("* -text");
    expect(readFileSync(deviceFile(), "utf8")).toContain(`memory_repo = ${JSON.stringify(clone)}`);
    expect(loadMemoryState().lastSync.push).toBeDefined();
    expect(r.status).toBe("applied");
    expect(codes(r)).toEqual(["memory_watcher_not_installed"]);
  });

  it("a second device on a remote whose HEAD is not main builds on origin/main", async () => {
    const bare = join(root, "mem.git");
    git(root, "-c", "init.defaultBranch=master", "init", "-q", "--bare", bare);
    await memoryInstall({ repoUrl: bare, dryRun: false }, deps());
    renameSync(join(home, "agent-memory"), join(root, "first-clone"));
    put(deviceFile(), `device = "laptop"\nrepo = ${JSON.stringify(join(home, "skills"))}\n`);
    const r = await memoryInstall({ repoUrl: bare, dryRun: false }, deps());
    expect(codes(r)).toEqual(["memory_watcher_not_installed"]);
    expect(Object.keys(parseMemoryConfig(git(bare, "show", "main:memory.toml")).devices).sort()).toEqual(["box", "laptop"]);
    expect(git(bare, "rev-list", "--max-parents=0", "main").split("\n")).toHaveLength(1);
  });

  it("refuses an http(s) install URL that carries a token", async () => {
    const r = await memoryInstall({ repoUrl: "https://u:tok@example.invalid/mem.git", dryRun: false }, deps());
    expect(r.status).toBe("refused");
    expect(exitCode(r)).toBe(2);
    expect(r.needsYou[0]!.action).toMatch(/SSH|credential helper/);
    expect(JSON.stringify(r)).not.toContain("tok@");
    expect(existsSync(join(home, "agent-memory"))).toBe(false);
  });

  it("reports why the remote refused the install push", async () => {
    const bare = bareRepo("mem");
    put(join(bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bare, "hooks", "pre-receive"), 0o755);
    const r = await memoryInstall({ repoUrl: bare, dryRun: false }, deps());
    expect(codes(r)).toEqual(["memory_install_failed"]);
    expect(r.needsYou[0]!.action).toContain("pre-receive hook declined");
  });

  it("with --dry-run writes nothing and returns planned", async () => {
    const bare = bareRepo("mem");
    const before = readFileSync(deviceFile(), "utf8");
    const r = await memoryInstall({ repoUrl: bare, dryRun: true }, deps());
    expect(r.status).toBe("planned");
    expect(r.effect.length).toBeGreaterThan(0);
    expect(existsSync(join(home, "agent-memory"))).toBe(false);
    expect(readFileSync(deviceFile(), "utf8")).toBe(before);
    expect(git(bare, "rev-list", "--all", "--count")).toBe("0");
  });

  it("lists this device in an existing memory.toml and restarts an installed watcher", async () => {
    const bare = bareRepo("mem", `central = ${JSON.stringify(`remote:${join(root, "mem.git")}`)}\n\n[devices.other]\n`);
    const state = loadState();
    state.keys["service:darwin:watch"] = "stale";
    saveState(state);
    const r = await memoryInstall({ repoUrl: bare, dryRun: false }, deps());
    expect(Object.keys(parseMemoryConfig(git(bare, "show", "main:memory.toml")).devices).sort()).toEqual(["box", "other"]);
    expect(codes(r)).toEqual([]);
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toBe(true);
  });

  // A sync saves owned.json under the lock; memory install's own load and save of it must not interleave with one.
  it("holds the sync lock while it records the restarted watcher", async () => {
    const bare = bareRepo("mem", `central = ${JSON.stringify(`remote:${join(root, "mem.git")}`)}\n\n[devices.other]\n`);
    const state = loadState();
    state.keys["service:darwin:watch"] = "stale";
    saveState(state);
    const tries: unknown[] = [];
    const run: Runner = async (cmd, args, opts) => {
      if (cmd === "launchctl" && args[0] === "bootstrap") tries.push(await withLock(() => "ran"));
      return fakeRun(cmd, args, opts);
    };
    await memoryInstall({ repoUrl: bare, dryRun: false }, { ...deps(), run });
    expect(tries.length).toBeGreaterThan(0);
    expect(tries.every((t) => t === "busy")).toBe(true);
  });

  it("leaves the watcher alone and says so when the sync lock stays held", async () => {
    const bare = bareRepo("mem", `central = ${JSON.stringify(`remote:${join(root, "mem.git")}`)}\n\n[devices.other]\n`);
    const state = loadState();
    state.keys["service:darwin:watch"] = "stale";
    saveState(state);
    writeFileSync(join(home, ".config", NAME, "sync.lock"), JSON.stringify({ pid: 1, host: "x", at: Date.now(), owner: "other" }));
    const r = await memoryInstall({ repoUrl: bare, dryRun: false }, { ...deps(), lockWaitMs: 300 });
    expect(codes(r)).toContain("sync_busy");
    expect(r.needsYou.find((n) => n.reason_code === "sync_busy")!.action).toContain("run the command again");
    expect(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toBe(false);
    expect(loadState().keys["service:darwin:watch"]).toBe("stale");
  });

  it("refuses a target path that is not a clone of the repo", async () => {
    const bare = bareRepo("mem");
    put(join(home, "agent-memory", "stray.txt"), "x");
    const r = await memoryInstall({ repoUrl: bare, dryRun: false }, deps());
    expect(r.status).toBe("refused");
    expect(readFileSync(deviceFile(), "utf8")).not.toContain("memory_repo");
  });

  it("as hub creates the bare repo, pushes to it and points origin at it", async () => {
    const remote = bareRepo("mem", `central = "device:box"\nmirror = "file:///mirror.git"\n\n[devices.box]\nbare_repo = "~/hub/memory.git"\n`);
    const r = await memoryInstall({ repoUrl: remote, dryRun: false }, deps());
    const hub = join(home, "hub", "memory.git");
    const clone = join(home, "agent-memory");

    expect(git(hub, "rev-parse", "--is-bare-repository")).toBe("true");
    expect(git(hub, "rev-parse", "--verify", "refs/heads/main")).toMatch(/^[0-9a-f]{40}$/);
    expect(git(hub, "remote", "get-url", "mirror")).toBe("file:///mirror.git");
    expect(git(clone, "remote", "get-url", "origin")).toBe(hub);
    expect(existsSync(join(process.cwd(), "~"))).toBe(false);
    expect(r.status).not.toBe("refused");
  });
});

describe("memory status", () => {
  async function installed() {
    await memoryInstall({ repoUrl: bareRepo("mem"), dryRun: false }, deps());
    return join(home, "agent-memory");
  }

  it("reports held keys, pending folders and conflict copies", async () => {
    const clone = await installed();
    const state = loadMemoryState();
    state.held = ["github.com/o/r"];
    const old = join(home, "old");
    put(join(old, "a.md"), "a");
    state.folders[`claude:${old}`] = { store: "claude", folder: old, key: null, status: "pending", firstSeen: "2020-01-01T00:00:00.000Z" };
    saveMemoryState(state);
    put(join(clone, ".conflicts", "claude", "home", "x.md.pro.2026.md"), "x");

    const out = await run(["memory", "status", "--json"], deps());
    const body = JSON.parse(out.stdout) as Record<string, unknown> & { needs_you: { reason_code: string }[] };
    expect(out.code).toBe(1);
    expect(body).toMatchObject({
      held: ["github.com/o/r"],
      conflicts: [".conflicts/claude/home/x.md.pro.2026.md"],
      pending: [{ store: "claude", folder: join(home, "old") }],
    });
    expect(body.lastSync).toHaveProperty("push");
    expect(body.stores).toEqual([
      { id: "claude", enabled: true, folders: 0, skipped: null },
      { id: "user-instructions", enabled: true, folders: 1, skipped: null },
      { id: "project-instructions", enabled: true, folders: 0, skipped: null },
      { id: "files", enabled: true, folders: 0, skipped: null },
    ]);
    expect(body.needs_you.map((n) => n.reason_code).sort()).toEqual(["memory_conflict_copies", "memory_folder_unresolved"]);
  });

  it("exits 0 when nothing is pending and refuses when not installed", async () => {
    await installed();
    expect((await memoryStatus(deps())).needsYou).toEqual([]);
    put(deviceFile(), `device = "box"\nrepo = "/x"\n`);
    expect((await memoryStatus(deps())).status).toBe("refused");
  });
});
