import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { memorySync } from "../../src/memory/sync.js";
import { git, tempDir } from "../helpers/git.js";

// One fixed two-device run through every built-in store and a custom folder store. The snapshot of the memory repo's
// tree and of each device's files pins what a store does, so a refactor of the store engine must leave it unchanged.

const TOML = (bare: string) => `central = ${JSON.stringify(`remote:${bare.replace(/\\/g, "/")}`)}
[devices.mac]
[devices.win]
[exclude]
paths = ["!%TEMP%/**", "!/tmp/**", "!/private/tmp/**"]
[resolver]
command = ["stub-resolver"]
timeout_s = 5
[stores.pi]
enabled = true
root = "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"
folders = "*"
project = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\\\\\]", ""], ["[/\\\\\\\\:]", "-"]], prefix = "--", suffix = "--" } }
exclude = ["dreams.jsonl"]
`;

const KEY = "github.com/o/gold";
const MERGED = "---\nname: x\ndescription: merged\n---\nmerged\n";
const stub: Runner = async () => ({ status: 0, stdout: MERGED, stderr: "" });
const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, text: string, at?: number) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (at !== undefined) utimesSync(file, at, at);
};

function device(name: string, bare: string) {
  const home = join(root, name);
  const clone = join(home, "memory");
  const claudeDir = join(home, ".claude");
  const piDir = join(home, ".pi", "agent");
  mkdirSync(join(claudeDir, "projects"), { recursive: true });
  mkdirSync(join(piDir, "memory"), { recursive: true });
  git(root, "clone", "-q", bare, clone);
  const proj = join(home, "p");
  mkdirSync(proj, { recursive: true });
  const repo = join(home, "repos", "gold");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "remote", "add", "origin", `https://${KEY}.git`);
  const wt = join(home, "wt", "gold-wt");
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  put(join(home, ".config", NAME, "device.toml"), `device = "${name}"\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(clone)}\n`);
  put(join(home, ".config", NAME, "owned.json"), JSON.stringify({ keys: { [`seen:${KEY}`]: JSON.stringify({ path: repo }) } }));
  const claudeMem = join(claudeDir, "projects", proj.replace(/[^A-Za-z0-9]/g, "-"));
  put(join(claudeMem, "s.jsonl"), JSON.stringify({ cwd: proj }) + "\n");
  const piSlug = `--${proj.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  put(join(piDir, "sessions", piSlug, "s.jsonl"), JSON.stringify({ cwd: proj }) + "\n");
  const vars = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
  const env = { ...process.env, ...vars, CLAUDE_CONFIG_DIR: claudeDir, PI_CODING_AGENT_DIR: piDir };
  return {
    home, clone, repo, wt,
    claude: join(claudeMem, "memory"),
    pi: join(piDir, "memory", piSlug),
    claudeMd: join(claudeDir, "CLAUDE.md"),
    sync: async () => {
      Object.assign(process.env, vars);
      resetProjectCache();
      return (await memorySync({ env, run: stub })).needsYou.map((n) => n.reason_code).sort();
    },
  };
}

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
const STAMP = /\.\d{8}T\d{6}Z/g;

function tree(base: string, skip: (rel: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const rel = relative(base, full).split("\\").join("/");
      if (skip(rel) || (e.isFile() && e.name === ".git")) continue;
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && rel === "memory.toml") out[rel] = "present";
      // A deletion record's name and content carry the wall-clock time, so both are compared without it.
      else if (e.isFile() && rel.startsWith(".deleted/")) {
        const { time: _time, ...rest } = JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
        out[rel.replace(/^\.deleted\/\d{8}T\d{6}Z/, ".deleted/<stamp>")] = createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 12);
      } else if (e.isFile()) out[rel.replace(STAMP, ".<stamp>").replace(/^\.claude\/projects\/[^/]+/, ".claude/projects/<p>").replace(/^\.pi\/agent\/memory\/--[^/]+--/, ".pi/agent/memory/<p>")] = sha(full);
    }
  };
  if (existsSync(base)) walk(base);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

const deviceTree = (home: string) => tree(home, (rel) =>
  rel === "memory" || rel === ".config" || rel === "gitconfig" || rel === "skills" ||
  (rel.includes(".git") && !/(^|\/)\.git(\/info(\/exclude)?)?$/.test(rel)) || /\.jsonl$/.test(rel));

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

function setup() {
  const bare = join(root, "central.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  writeFileSync(join(seed, "memory.toml"), TOML(bare));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");
  return { mac: device("mac", bare), win: device("win", bare) };
}

const facts = (d: ReturnType<typeof device>) => readdirSync(d.claude).sort();

describe("deleting files against removing their folder", { timeout: 600_000 }, () => {
  it("writes back a memory folder that was removed and made again empty while sync was off", async () => {
    const { mac, win } = setup();
    for (const n of ["x", "y"]) put(join(mac.claude, `${n}.md`), `---\nname: ${n}\ndescription: d\n---\n${n}\n`);
    put(join(mac.claude, "MEMORY.md"), "- [x](x.md)\n- [y](y.md)\n");
    expect(await mac.sync()).toEqual([]);
    rmSync(mac.claude, { recursive: true });
    mkdirSync(mac.claude);

    expect(await mac.sync()).toEqual([]);
    expect(facts(mac)).toEqual(["MEMORY.md", "x.md", "y.md"]);
    expect(await win.sync()).toEqual([]);
    expect(facts(win)).toEqual(["MEMORY.md", "x.md", "y.md"]);
  });

  it("deletes on every device the files removed from a memory folder that stays", async () => {
    const { mac, win } = setup();
    for (const n of ["x", "y"]) put(join(mac.claude, `${n}.md`), `---\nname: ${n}\ndescription: d\n---\n${n}\n`);
    expect(await mac.sync()).toEqual([]);
    expect(await win.sync()).toEqual([]);
    expect(facts(win)).toEqual(["x.md", "y.md"]);

    for (const n of readdirSync(mac.claude)) rmSync(join(mac.claude, n));
    expect(await mac.sync()).toEqual([]);
    expect(facts(mac)).toEqual([]);
    expect(await win.sync()).toEqual([]);
    expect(facts(win)).toEqual([]);
  });
});

describe("a memory folder under the home key", { timeout: 600_000 }, () => {
  const homeFolder = (d: ReturnType<typeof device>) => {
    const dir = join(d.home, ".claude", "projects", d.home.replace(/[^A-Za-z0-9]/g, "-"));
    put(join(dir, "s.jsonl"), JSON.stringify({ cwd: d.home }) + "\n");
    mkdirSync(join(dir, "memory"), { recursive: true });
    return join(dir, "memory");
  };
  const fact = (n: string, body: string) => `---\nname: ${n}\ndescription: d\n---\n${body}\n`;

  it("keeps carrying new and nested files between devices after the first copy", async () => {
    const { mac, win } = setup();
    const macHome = homeFolder(mac);
    const winHome = homeFolder(win);
    put(join(macHome, "MEMORY.md"), "- [a](a.md)\n");
    put(join(macHome, "a.md"), fact("a", "one"));
    put(join(macHome, "sub", "x.md"), fact("x", "nested"));
    expect(await mac.sync()).toEqual([]);
    expect(await win.sync()).toEqual([]);
    expect(readFileSync(join(winHome, "sub", "x.md"), "utf8")).toBe(fact("x", "nested"));

    put(join(macHome, "MEMORY.md"), "- [a](a.md)\n- [b](b.md)\n");
    put(join(macHome, "b.md"), fact("b", "two"));
    put(join(macHome, "sub", "x.md"), fact("x", "nested edit"));
    expect(await mac.sync()).toEqual([]);
    expect(await win.sync()).toEqual([]);
    expect(readFileSync(join(winHome, "MEMORY.md"), "utf8")).toBe("- [a](a.md)\n- [b](b.md)\n");
    expect(readFileSync(join(winHome, "b.md"), "utf8")).toBe(fact("b", "two"));
    expect(readFileSync(join(winHome, "sub", "x.md"), "utf8")).toBe(fact("x", "nested edit"));
    expect(existsSync(join(win.clone, "claude", "home", "sub", "x.md"))).toBe(true);
  });
});

describe("deleting files in several stores in one pass", { timeout: 600_000 }, () => {
  it("pauses once for the whole pass", async () => {
    process.env.ENPLACE_DELETE_SETTLE_MS = "777";
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const { mac } = setup();
      for (const dir of [mac.claude, mac.pi]) {
        put(join(dir, "MEMORY.md"), "- [a](a.md)\n");
        put(join(dir, "a.md"), "---\nname: a\ndescription: d\n---\na\n");
      }
      expect(await mac.sync()).toEqual([]);
      for (const dir of [mac.claude, mac.pi]) rmSync(join(dir, "a.md"));
      timers.mockClear();
      expect(await mac.sync()).toEqual([]);
      expect(timers.mock.calls.filter(([, ms]) => ms === 777)).toHaveLength(1);
      expect([facts(mac), readdirSync(mac.pi)]).toEqual([["MEMORY.md"], ["MEMORY.md"]]);
    } finally {
      timers.mockRestore();
      delete process.env.ENPLACE_DELETE_SETTLE_MS;
    }
  });
});

describe("store engine golden run", { timeout: 600_000 }, () => {
  it("leaves the memory repo and both devices exactly as recorded", async () => {
    const { mac, win } = setup();
    const T0 = 1_800_000_000;
    const runs: string[][] = [];

    // Round 1: mac writes into every store.
    put(join(mac.claude, "MEMORY.md"), "- [a](a.md)\n- [b](b.md)\n", T0);
    put(join(mac.claude, "a.md"), "---\nname: a\ndescription: a\n---\nalpha\n", T0);
    put(join(mac.claude, "b.md"), "---\nname: b\ndescription: b\n---\nbeta\n", T0);
    put(join(mac.pi, "MEMORY.md"), "- [x](x.md)\n", T0);
    put(join(mac.pi, "x.md"), "---\nname: x\ndescription: d\n---\nbase\n", T0);
    put(join(mac.pi, "dreams.jsonl"), "{}\n", T0);
    put(mac.claudeMd, "user rules\n", T0);
    put(join(mac.repo, "CLAUDE.local.md"), "local rules\n", T0);
    put(join(mac.repo, ".claude", "CLAUDE.md"), "nested rules\n", T0);
    runs.push(await mac.sync(), await win.sync());

    // Round 2: both edit; win deletes a fact, mac edits a fact win also edits (resolver), both edit an instruction file.
    rmSync(join(win.claude, "b.md"));
    put(join(win.claude, "MEMORY.md"), "- [a](a.md)\n", T0 + 10);
    put(join(win.pi, "x.md"), "---\nname: x\ndescription: d\n---\nwin edit\n", T0 + 10);
    put(join(mac.pi, "x.md"), "---\nname: x\ndescription: d\n---\nmac edit\n", T0 + 20);
    put(join(win.repo, "CLAUDE.local.md"), "win rules\n", T0 + 10);
    put(join(mac.repo, "CLAUDE.local.md"), "mac rules\n", T0 + 20);
    put(join(win.wt, ".claude", "CLAUDE.md"), "nested from worktree\n", T0 + 10);
    put(win.claudeMd, "user rules\nmore\n", T0 + 10);
    runs.push(await win.sync(), await mac.sync(), await win.sync(), await mac.sync());

    expect({
      runs,
      clone: tree(mac.clone, (rel) => rel === ".git"),
      mac: deviceTree(mac.home),
      win: deviceTree(win.home),
    }).toMatchSnapshot();
  });
});
