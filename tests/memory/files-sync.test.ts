import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { memoryRm } from "../../src/memory/conflicts.js";
import { memoryDeleted, memoryRestore } from "../../src/memory/deleted-cli.js";
import { memoryStatus } from "../../src/memory/status.js";
import { memorySync, type MemorySyncDeps } from "../../src/memory/sync.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const tomlStr = (s: string) => JSON.stringify(s.replace(/\\/g, "/"));
const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

function bareRepo(name: string, toml: string): string {
  const bare = join(root, `${name}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, `${name}-seed`);
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  writeFileSync(join(seed, "memory.toml"), toml);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");
  return bare;
}

interface Dev {
  name: string;
  home: string;
  clone: string;
  claudeMd: string;
  sync: (extra?: Partial<MemorySyncDeps>) => ReturnType<typeof memorySync>;
  // Makes this device the one commands act as, and returns its deps.
  use: () => MemorySyncDeps;
}

const noopRunner: Runner = async () => ({ status: 1, stdout: "", stderr: "" });

function device(name: string, bare: string): Dev {
  const home = join(root, `home-${name}`);
  const clone = join(home, "memory");
  const claudeDir = join(home, ".claude");
  mkdirSync(join(claudeDir, "projects"), { recursive: true });
  git(root, "clone", "-q", bare, clone);
  put(
    join(home, ".config", NAME, "device.toml"),
    `device = ${JSON.stringify(name)}\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(clone)}\n`,
  );
  const vars = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
  const env = { ...process.env, ...vars, CLAUDE_CONFIG_DIR: claudeDir };
  return {
    name,
    home,
    clone,
    claudeMd: join(claudeDir, "CLAUDE.md"),
    sync: (extra = {}) => {
      Object.assign(process.env, vars);
      resetProjectCache();
      return memorySync({ env, run: noopRunner, ...extra });
    },
    use: () => {
      Object.assign(process.env, vars);
      resetProjectCache();
      return { env, run: noopRunner };
    },
  };
}

function pair(extraToml = "") {
  const bare = join(root, "central.git");
  bareRepo(
    "central",
    `central = ${tomlStr(`remote:${bare}`)}\n[devices.mac]\n[devices.win]\n[exclude]\npaths = ["!%TEMP%/**", "!/tmp/**", "!/private/tmp/**"]\n${extraToml}`,
  );
  return { bare, mac: device("mac", bare), win: device("win", bare) };
}

const codes = (r: { needsYou: { reason_code: string }[] }) => r.needsYou.map((n) => n.reason_code);

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const TOKEN = "ghp_a1B2c3D4e5F6g7H8i9J0kLmN";
const KEY = "github.com/o/plans-demo";

const OTHER = "github.com/o/other";
const listed = (paths: Record<string, string[]>) =>
  `[files.paths]\n${Object.entries(paths).map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`).join("\n")}\n`;

function initCheckout(d: Dev) {
  const make = (name: string, key: string) => {
    const main = join(d.home, "repos", name);
    mkdirSync(main, { recursive: true });
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "remote", "add", "origin", `https://${key}.git`);
    return main;
  };
  const main = make("demo", KEY);
  const other = make("other", OTHER);
  const wt = join(d.home, "worktrees", "demo-wt");
  git(main, "worktree", "add", "-q", "-b", "feat", wt);
  put(join(d.home, ".config", NAME, "owned.json"), JSON.stringify({ keys: {
    [`seen:${KEY}`]: JSON.stringify({ path: main }), [`seen:${OTHER}`]: JSON.stringify({ path: other }),
  } }));
  return { main, wt, other };
}

const cloneText = (clone: string): string => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === ".git" ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [readFileSync(join(dir, e.name), "utf8")]);
  return walk(clone).join("\n");
};

describe("files store sync", { timeout: 120_000 }, () => {
  it("syncs files under a project's personal path between its main checkouts, keeps credentials, worktrees and other projects out, and syncs deletions", async () => {
    const { mac, win } = pair(listed({ [KEY]: [".claude/plans", "NOTES.md"] }));
    const macRepo = initCheckout(mac);
    const winRepo = initCheckout(win);

    put(join(macRepo.main, ".claude", "plans", "roadmap.md"), "# Roadmap\n");
    put(join(macRepo.main, ".claude", "plans", "sub", "detail.md"), "detail\n");
    put(join(macRepo.main, "NOTES.md"), "notes\n");
    put(join(macRepo.main, ".claude", "other.md"), "not listed\n");
    put(join(macRepo.other, ".claude", "plans", "elsewhere.md"), "another project's plan\n");
    put(join(macRepo.main, ".claude", "plans", ".env"), "FOO=bar\n");
    put(join(macRepo.main, ".claude", "plans", "keys.md"), `token ${TOKEN}\n`);
    put(join(macRepo.main, ".claude", "plans", "vendor", "x.md"), "nested checkout\n");
    mkdirSync(join(macRepo.main, ".claude", "plans", "vendor", ".git"));

    const first = await mac.sync();
    expect(first.needsYou.map((n) => [n.reason_code, n.scope])).toEqual([
      ["memory_file_held", join(macRepo.main, ".claude", "plans", ".env")],
      ["memory_file_held", join(macRepo.main, ".claude", "plans", "keys.md")],
    ]);
    expect(first.needsYou.map((n) => n.action).join("\n")).not.toContain(TOKEN);
    expect(cloneText(mac.clone)).not.toContain(TOKEN);
    expect(cloneText(mac.clone)).not.toContain("FOO=bar");

    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(join(winRepo.main, ".claude", "plans", "roadmap.md"))).toBe("# Roadmap\n");
    expect(read(join(winRepo.main, ".claude", "plans", "sub", "detail.md"))).toBe("detail\n");
    expect(read(join(winRepo.main, "NOTES.md"))).toBe("notes\n");
    expect(read(join(winRepo.main, ".claude", "other.md"))).toBeNull();
    expect(read(join(winRepo.other, ".claude", "plans", "elsewhere.md"))).toBeNull();
    expect(cloneText(mac.clone)).not.toContain("another project's plan");
    expect(read(join(winRepo.main, ".claude", "plans", ".env"))).toBeNull();
    expect(read(join(winRepo.main, ".claude", "plans", "keys.md"))).toBeNull();
    expect(read(join(winRepo.main, ".claude", "plans", "vendor", "x.md"))).toBeNull();
    expect(read(join(winRepo.wt, ".claude", "plans", "roadmap.md"))).toBeNull();
    expect(read(join(mac.home, "worktrees", "demo-wt", "NOTES.md"))).toBeNull();
    expect(read(join(winRepo.main, ".git", "info", "exclude"))).toContain("/.claude/plans/roadmap.md");

    rmSync(join(winRepo.main, ".claude", "plans", "sub", "detail.md"));
    put(join(winRepo.main, ".claude", "plans", "roadmap.md"), "# Roadmap\n\n- milestone one\n");
    expect((await win.sync()).needsYou).toEqual([]);
    expect((await mac.sync()).needsYou.map((n) => n.reason_code)).toEqual(["memory_file_held", "memory_file_held"]);
    expect(read(join(macRepo.main, ".claude", "plans", "sub", "detail.md"))).toBeNull();
    expect(read(join(macRepo.main, ".claude", "plans", "roadmap.md"))).toBe("# Roadmap\n\n- milestone one\n");
  });

  it("leaves files git tracks alone, and unreported by the credential guard, even when a personal path covers them", async () => {
    const { mac, win } = pair(listed({ [KEY]: [".claude"] }));
    const macRepo = initCheckout(mac);
    const winRepo = initCheckout(win);
    put(join(macRepo.main, ".claude", "adr", "0001-choice.md"), "tracked on mac\n");
    put(join(macRepo.main, ".claude", "deploy.pem"), "-----BEGIN PRIVATE KEY-----\n");
    git(macRepo.main, "add", "-f", ".claude/adr/0001-choice.md", ".claude/deploy.pem");
    git(macRepo.main, "commit", "-q", "-m", "adr");
    put(join(macRepo.main, ".claude", "plans", "p.md"), "plan\n");

    expect((await mac.sync()).needsYou).toEqual([]);
    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(join(winRepo.main, ".claude", "plans", "p.md"))).toBe("plan\n");
    expect(read(join(winRepo.main, ".claude", "adr", "0001-choice.md"))).toBeNull();
  });

  it("syncs a folder under home on every device, leaves files an instruction store owns to it, and syncs deletions", async () => {
    const { mac, win } = pair(listed({ "~": [".pi/agent/my-memory", ".claude"] }));
    put(join(mac.home, ".pi", "agent", "my-memory", "facts", "a.md"), "fact a\n");
    put(join(mac.home, ".pi", "agent", "my-memory", "index.json"), "{}\n");
    put(join(mac.home, ".claude", "notes.md"), "home note\n");
    put(mac.claudeMd, "user rules\n");

    expect((await mac.sync()).needsYou).toEqual([]);
    expect((await win.sync()).needsYou).toEqual([]);
    expect(read(join(win.home, ".pi", "agent", "my-memory", "facts", "a.md"))).toBe("fact a\n");
    expect(read(join(win.home, ".pi", "agent", "my-memory", "index.json"))).toBe("{}\n");
    expect(read(join(win.home, ".claude", "notes.md"))).toBe("home note\n");
    expect(read(win.claudeMd)).toBe("user rules\n");
    expect(existsSync(join(mac.clone, "files", "~", ".claude%2FCLAUDE.md"))).toBe(false);
    expect(existsSync(join(mac.clone, "user-instructions", "claude", "CLAUDE.md"))).toBe(true);

    rmSync(join(win.home, ".pi", "agent", "my-memory", "facts", "a.md"));
    expect((await win.sync()).needsYou).toEqual([]);
    expect((await mac.sync()).needsYou).toEqual([]);
    expect(read(join(mac.home, ".pi", "agent", "my-memory", "facts", "a.md"))).toBeNull();
  });

  it("reports a deletion on both devices, lists it, and restores a deleted folder's files on every device", async () => {
    const { mac, win } = pair(listed({ "~": [".pi/agent/my-memory"] }));
    const mem = (d: Dev, rel: string) => join(d.home, ".pi", "agent", "my-memory", ...rel.split("/"));
    put(mem(mac, "facts/a.md"), "fact a\n");
    put(mem(mac, "facts/b.md"), "fact b\n");
    put(mem(mac, "index.json"), "{}\n");
    await mac.sync();
    await win.sync();

    rmSync(mem(win, "facts"), { recursive: true });
    const removed = (r: { changed: { operation: string; item: string; summary: string }[] }) =>
      r.changed.filter((c) => c.operation === "remove").map((c) => [c.item, c.summary]);
    const gone = ["files/~/.pi/agent/my-memory/facts/a.md", "files/~/.pi/agent/my-memory/facts/b.md"];
    expect(removed(await win.sync()).map(([item]) => item).sort()).toEqual(gone);
    const arrived = removed(await mac.sync());
    expect(arrived.map(([item]) => item).sort()).toEqual(gone);
    expect(arrived[0]![1]).toMatch(/^win deleted .* on every device; undo with .* memory restore /);
    expect(read(mem(mac, "facts/a.md"))).toBeNull();

    const listedNow = await memoryDeleted({}, mac.use());
    expect(listedNow.deleted!.map((d) => [d.display, d.device, d.present]).sort()).toEqual(gone.map((p) => [p, "win", false]));
    const status = await memoryStatus(mac.use());
    expect(status.unchanged.find((u) => u.reason_code === "memory_recent_deletions")?.reason).toMatch(/^2 files were deleted on every device in the last 7 days/);

    const restored = await memoryRestore("files/~/.pi/agent/my-memory/facts", {}, mac.use());
    expect(restored.status).toBe("applied");
    expect(read(mem(mac, "facts/a.md"))).toBe("fact a\n");
    expect(read(mem(mac, "facts/b.md"))).toBe("fact b\n");
    await win.sync();
    expect(read(mem(win, "facts/a.md"))).toBe("fact a\n");
    expect((await memoryDeleted({}, win.use())).deleted).toEqual([]);

    // An explicit rm is recorded too, so it can be undone the same way.
    expect((await memoryRm("files/~/.pi/agent/my-memory/index.json", {}, win.use())).status).toBe("applied");
    expect((await memoryDeleted({}, win.use())).deleted!.map((d) => [d.display, d.device])).toEqual([["files/~/.pi/agent/my-memory/index.json", "win"]]);
    await memoryRestore("files/~/.pi/agent/my-memory/index.json", {}, win.use());
    await mac.sync();
    expect(read(mem(mac, "index.json"))).toBe("{}\n");
  });
});
