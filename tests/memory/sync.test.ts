import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { exitCode, renderText } from "../../src/output.js";
import { machineId } from "../../src/repo.js";
import { centralUrl } from "../../src/memory/central.js";
import { parseMemoryConfig } from "../../src/memory/config.js";
import { loadMemoryState, saveMemoryState } from "../../src/memory/state.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { memoryStatus } from "../../src/memory/status.js";
import { memorySync, type MemorySyncDeps } from "../../src/memory/sync.js";
import { git, tempDir } from "../helpers/git.js";
import { gitBin } from "../../src/git.js";

const PI_SPEC = `
[stores.pi]
enabled = true
root = "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"
folders = "*"
project = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\\\\\]", ""], ["[/\\\\\\\\:]", "-"]], prefix = "--", suffix = "--" } }
exclude = [".consolidate-lock", "dreams.jsonl"]
`;
const BROKEN_PI = `
[stores.pi]
root = "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"
folders = "*"
`;
const RESOLVER = `
[resolver]
command = ["stub-resolver"]
timeout_s = 5
`;
const MERGED = "---\nname: x\ndescription: merged\n---\nmerged\n";
const fact = (body: string) => `---\nname: x\ndescription: d\n---\n${body}\n`;
const stub: Runner = async () => ({ status: 0, stdout: MERGED, stderr: "" });

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const g = (cwd: string, ...args: string[]) =>
  execFileSync(gitBin(), args, { cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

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

interface Dev {
  name: string;
  home: string;
  clone: string;
  claude: (project: string) => string;
  pi: (project: string) => string;
  project: (name: string) => string;
  sync: (extra?: Partial<MemorySyncDeps>) => ReturnType<typeof memorySync>;
}

function device(name: string, bare: string): Dev {
  const home = join(root, `home-${name}`);
  const clone = join(home, "memory");
  const claudeDir = join(home, ".claude");
  const piDir = join(home, ".pi/agent");
  mkdirSync(join(claudeDir, "projects"), { recursive: true });
  mkdirSync(join(piDir, "memory"), { recursive: true });
  git(root, "clone", "-q", bare, clone);
  put(
    join(home, ".config", NAME, "device.toml"),
    `device = "${name}"\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(clone)}\n`,
  );
  const vars = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
  const env = { ...process.env, ...vars, CLAUDE_CONFIG_DIR: claudeDir, PI_CODING_AGENT_DIR: piDir };
  const claudeSlug = (p: string) => p.replace(/[^A-Za-z0-9]/g, "-");
  const piSlug = (p: string) => `--${p.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return {
    name,
    home,
    clone,
    project: (p) => {
      const dir = join(home, p);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    claude: (project) => {
      const slugDir = join(claudeDir, "projects", claudeSlug(project));
      put(join(slugDir, "s.jsonl"), JSON.stringify({ cwd: project }) + "\n");
      mkdirSync(join(slugDir, "memory"), { recursive: true });
      return join(slugDir, "memory");
    },
    pi: (project) => {
      const slug = piSlug(project);
      put(join(piDir, "sessions", slug, "s.jsonl"), JSON.stringify({ cwd: project }) + "\n");
      mkdirSync(join(piDir, "memory", slug), { recursive: true });
      return join(piDir, "memory", slug);
    },
    sync: (extra = {}) => {
      Object.assign(process.env, vars);
      resetProjectCache();
      return memorySync({ env, run: stub, ...extra });
    },
  };
}

const claudeNative = (d: Dev, p: string) =>
  join(d.home, ".claude/projects", join(d.home, p).replace(/[^A-Za-z0-9]/g, "-"), "memory");
const committedMarkers = (clone: string) => {
  const revs = g(clone, "rev-list", "--all").split("\n").filter(Boolean);
  return revs.flatMap((rev) => {
    try {
      return g(clone, "grep", "-l", "<<<<<<<", rev).split("\n").filter(Boolean);
    } catch {
      return [];
    }
  });
};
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

describe("centralUrl", () => {
  const HUB = (bare: string) => `central = "device:workstation"\n[devices.workstation]\nssh = "workstation"\nbare_repo = '${bare}'\n[devices.pro]\n`;
  it.each([
    ["the hub expands its local bare repo", HUB("~/agent-memory.git"), "workstation", "/h/agent-memory.git"],
    ["a peer keeps a home-relative bare repo", HUB("~/agent-memory.git"), "pro", "workstation:~/agent-memory.git"],
    ["a peer gets a Windows bare path with a space", HUB("C:\\Users\\Tyler Ho\\agent-memory.git"), "pro", "workstation:C:/Users/Tyler Ho/agent-memory.git"],
    ["remote mode uses the URL", `central = "remote:git@github.com:o/m.git"\n`, "pro", "git@github.com:o/m.git"],
  ])("centralUrl: %s", (_n, toml, self, want) => {
    expect(centralUrl(parseMemoryConfig(toml), self, { HOME: "/h" })).toBe(want);
  });
});

describe("memorySync", { timeout: 30_000 }, () => {
  const remoteToml = (bare: string, extra = PI_SPEC) => `central = "remote:${bare}"\n[devices.a]\n[devices.b]\n${extra}${RESOLVER}`;

  function pair(extra?: string) {
    const bare = join(root, "central.git");
    bareRepo("central", remoteToml(bare, extra));
    return { bare, a: device("a", bare), b: device("b", bare) };
  }

  it("remote mode: a fact saved on one device reaches the other's native folder after one sync each", async () => {
    const { a, b } = pair();
    const projA = a.project("proj");
    b.project("proj");
    put(join(a.claude(projA), "x.md"), fact("from a"));
    put(join(a.pi(projA), "MEMORY.md"), "- [X](x.md)\n");
    Object.assign(process.env, { GIT_AUTHOR_NAME: "shell", GIT_COMMITTER_NAME: "shell" });

    const ra = await a.sync();
    expect(ra.needsYou).toEqual([]);
    expect(ra.status).toBe("applied");
    expect(g(a.clone, "log", "-1", "--format=%an %cn")).toBe("a a");

    const rb = await b.sync();
    expect(rb.needsYou).toEqual([]);
    expect(read(join(claudeNative(b, "proj"), "x.md"))).toBe(fact("from a"));
    const piB = join(b.home, ".pi/agent/memory", `--${join(b.home, "proj").replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    expect(read(join(piB, "MEMORY.md"))).toBe("- [X](x.md)\n");
    expect(loadMemoryState(join(b.home, ".config", NAME, "memory.json")).manifest[join(piB, "MEMORY.md")]).toBeDefined();
  });

  describe("instruction files", () => {
    const KEY = "example.com/o/proj";
    function checkoutOn(d: Dev) {
      const proj = join(d.home, "code", "proj");
      mkdirSync(proj, { recursive: true });
      git(proj, "init", "-q", "-b", "main");
      git(proj, "commit", "-q", "--allow-empty", "-m", "init");
      git(proj, "remote", "add", "origin", `https://${KEY}.git`);
      appendFileSync(join(d.home, ".config", NAME, "device.toml"), `search_roots = [${JSON.stringify(join(d.home, "code"))}]\n`);
      return proj;
    }
    const memoryBlock = (proj: string) =>
      /# enplace-memory managed begin\n([\s\S]*?)# enplace-memory managed end/.exec(read(join(proj, ".git/info/exclude")) ?? "")?.[1] ?? null;

    it("an untracked project file reaches the other device's checkout and is excluded there, and a tracked one stays with git", async () => {
      const { a, b } = pair();
      const [projA, projB] = [checkoutOn(a), checkoutOn(b)];
      put(join(projA, "AGENTS.md"), "tracked");
      git(projA, "add", "AGENTS.md");
      git(projA, "commit", "-q", "-m", "agents");
      put(join(projA, "AGENTS.override.md"), "override");

      expect((await a.sync()).needsYou).toEqual([]);
      expect((await b.sync()).needsYou).toEqual([]);
      expect(read(join(projB, "AGENTS.override.md"))).toBe("override");
      expect(memoryBlock(projB)).toBe("/AGENTS.override.md\n");
      expect(memoryBlock(projA)).toBeNull();
      expect(existsSync(join(a.clone, "project-instructions", ...KEY.split("/"), "AGENTS.md"))).toBe(false);
    });

    it("conflicting edits to an instruction file keep a conflict copy and never call the resolver", async () => {
      const { a, b } = pair();
      const calls: string[] = [];
      const run: Runner = async (cmd, args, opts) => (calls.push(cmd), stub(cmd, args, opts));
      const user = (d: Dev) => join(d.home, ".claude", "CLAUDE.md");
      put(user(a), "base\n");
      await a.sync({ run });
      await b.sync({ run });
      expect(read(user(b))).toBe("base\n");

      put(user(a), "from a\n");
      put(user(b), "from b\n");
      await a.sync({ run });
      await b.sync({ run });
      expect(calls).toEqual([]);
      expect(readdirSync(join(b.clone, ".conflicts", "user-instructions", "claude"))).toHaveLength(1);
      expect(committedMarkers(b.clone)).toEqual([]);
    });
  });

  function lateJoin(bFiles: Record<string, string>) {
    const bare = join(root, "central.git");
    bareRepo("central", remoteToml(bare));
    const a = device("a", bare);
    const claudeA = a.claude(a.project("proj"));
    put(join(claudeA, "x.md"), fact("x"));
    put(join(claudeA, "y.md"), fact("y"));
    put(join(claudeA, "MEMORY.md"), "- [X](x.md)\n- [Y](y.md)\n");
    return {
      a, claudeA,
      joinB: async () => {
        await a.sync();
        const b = device("b", bare);
        const claudeB = b.claude(b.project("proj"));
        for (const [f, text] of Object.entries(bFiles)) put(join(claudeB, f), text);
        return { b, claudeB };
      },
    };
  }

  it("a memory sync skipped on a held lock reports one skipped line and is refused", async () => {
    const bare = join(root, "central.git").replace(/\\/g, "/");
    bareRepo("central", remoteToml(bare));
    const a = device("a", bare);
    const pid = process.ppid;
    put(join(a.home, ".config", NAME, "memory.lock"), JSON.stringify({ pid, machine: machineId(), at: Date.now(), owner: "other" }));

    const r = await a.sync();
    expect(r.status).toBe("refused");
    expect(r.skipped).toEqual({ reason_code: "memory_sync_busy", reason: expect.stringContaining(`pid ${pid}`), pid });
    expect(renderText(r)).toBe(`Sync skipped. Another memory sync (pid ${pid}) holds the lock, so nothing was checked or changed.
`);
    expect(exitCode(r)).toBe(2);
  });

  it("a device that joins after memory exists receives it, and its own memory reaches the others", async () => {
    const { a, claudeA, joinB } = lateJoin({ "z.md": fact("z") });
    const { b, claudeB } = await joinB();
    for (let i = 0; i < 2; i++) expect((await b.sync()).needsYou).toEqual([]);
    await a.sync();
    expect(readdirSync(claudeB).sort()).toEqual(["MEMORY.md", "x.md", "y.md", "z.md"]);
    expect(read(join(claudeA, "z.md"))).toBe(fact("z"));
  });

  it("an index that collides on copy in is merged line by line without calling the resolver", async () => {
    const { joinB } = lateJoin({ "z.md": fact("z"), "MEMORY.md": "- [Z](z.md)\n- [Gone](gone.md)\n" });
    const { b, claudeB } = await joinB();
    const calls: string[] = [];
    const run: Runner = async (cmd, args, opts) => (calls.push(cmd), stub(cmd, args, opts));
    expect((await b.sync({ run })).needsYou).toEqual([]);
    expect(calls).toEqual([]);
    expect(read(join(claudeB, "MEMORY.md"))).toBe("- [Z](z.md)\n- [X](x.md)\n- [Y](y.md)\n");
    expect(existsSync(join(b.clone, ".conflicts"))).toBe(false);
  });

  it.each([
    ["loses its clone and memory.json", true],
    ["loses its clone and an unpushed commit but keeps memory.json", false],
  ])("a device that %s does not undo newer edits or deletions made elsewhere", async (_n, loseState) => {
    const { bare, a, b } = pair();
    const ca = a.claude(a.project("proj"));
    const cb = b.claude(b.project("proj"));
    put(join(ca, "x.md"), fact("v1"));
    put(join(ca, "y.md"), fact("y"));
    await a.sync();
    await b.sync();
    const old = new Date(Date.now() - 3600_000);
    for (const f of ["x.md", "y.md"]) utimesSync(join(cb, f), old, old);
    put(join(ca, "x.md"), fact("v2 newer"));
    rmSync(join(ca, "y.md"));
    await a.sync();

    const stateFile = join(b.home, ".config", NAME, "memory.json");
    if (loseState) rmSync(stateFile);
    else {
      const st = loadMemoryState(stateFile);
      for (const id of Object.keys(st.copiedHead)) st.copiedHead[id] = "0".repeat(40);
      saveMemoryState(st);
    }
    rmSync(b.clone, { recursive: true, force: true });
    git(root, "clone", "-q", bare, b.clone);
    const fail: Runner = async () => ({ status: 1, stdout: "", stderr: "" });
    await b.sync({ run: fail });
    await a.sync({ run: fail });
    expect([read(join(ca, "x.md")), read(join(cb, "x.md"))]).toEqual([fact("v2 newer"), fact("v2 newer")]);
    expect([read(join(ca, "y.md")), read(join(cb, "y.md"))]).toEqual([null, null]);
  });

  it("hub mode: the hub syncs against its local bare repo and mirrors to the mirror remote", async () => {
    const bare = join(root, "hub.git");
    const mirror = bareRepo("mirror");
    bareRepo("hub", `central = "device:hub"\nmirror = ${JSON.stringify(mirror)}\n[devices.hub]\nssh = "hub"\nbare_repo = ${JSON.stringify(bare)}\n${PI_SPEC}`);
    const hub = device("hub", bare);
    const proj = hub.project("proj");
    put(join(hub.claude(proj), "x.md"), fact("hub"));

    const r = await hub.sync();
    expect(r.needsYou).toEqual([]);
    const head = g(bare, "rev-parse", "main");
    expect(g(bare, "show", "main:claude/home/proj/x.md") + "\n").toBe(fact("hub"));
    expect(g(mirror, "rev-parse", "main")).toBe(head);
    expect(loadMemoryState(join(hub.home, ".config", NAME, "memory.json")).mirroredHead).toBe(head);
  });

  it("hub mode: a failing mirror push waits out a backoff before it is retried", async () => {
    const bare = join(root, "hub.git");
    const mirror = join(root, "mirror.git");
    bareRepo("hub", `central = "device:hub"\nmirror = ${JSON.stringify(mirror)}\n[devices.hub]\nssh = "hub"\nbare_repo = ${JSON.stringify(bare)}\n${PI_SPEC}`);
    const hub = device("hub", bare);
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    const at = (s: number) => ({ now: () => new Date(t0 + s * 1000) });
    const mirrorNotes = (r: Awaited<ReturnType<typeof hub.sync>>) => r.unchanged.filter((u) => u.reason_code === "memory_mirror_failed").length;

    expect(mirrorNotes(await hub.sync(at(0)))).toBe(1);
    bareRepo("mirror");
    expect(mirrorNotes(await hub.sync(at(30)))).toBe(1);
    expect(() => g(mirror, "rev-parse", "--verify", "main")).toThrow();
    expect(mirrorNotes(await hub.sync(at(61)))).toBe(0);
    expect(g(mirror, "rev-parse", "main")).toBe(g(bare, "rev-parse", "main"));
  });

  it("a central switched to an empty repo receives the clone's history", async () => {
    const { bare, a } = pair();
    put(join(a.claude(a.project("proj")), "x.md"), fact("x"));
    await a.sync();
    const fresh = bareRepo("fresh");
    writeFileSync(join(a.clone, "memory.toml"), read(join(a.clone, "memory.toml"))!.replace(bare, fresh));
    g(a.clone, "commit", "-qam", "switch central");
    g(a.clone, "push", "-q", "origin", "HEAD:main");
    expect((await a.sync()).needsYou).toEqual([]);
    expect(g(fresh, "rev-parse", "main")).toBe(g(a.clone, "rev-parse", "HEAD"));
  });

  it("concurrent edits to one fact converge on both devices", async () => {
    const { a, b } = pair();
    const projA = a.project("proj");
    const projB = b.project("proj");
    put(join(a.claude(projA), "x.md"), fact("v1"));
    await a.sync();
    await b.sync();
    const nativeA = join(claudeNative(a, "proj"), "x.md");
    const nativeB = join(b.claude(projB), "x.md");
    expect(read(nativeB)).toBe(fact("v1"));

    put(nativeA, fact("edit on a"));
    put(nativeB, fact("edit on b"));
    for (let i = 0; i < 2; i++) {
      expect((await a.sync()).needsYou).toEqual([]);
      expect((await b.sync()).needsYou).toEqual([]);
    }
    expect(read(nativeA)).toBe(MERGED);
    expect(read(nativeB)).toBe(MERGED);
  });

  it("a folder that lost every synced file is written back from the clone and reported once, not deleted everywhere", async () => {
    const { a, b } = pair();
    const dir = a.claude(a.project("proj"));
    for (const n of ["x", "y"]) put(join(dir, `${n}.md`), fact(n));
    put(join(dir, "MEMORY.md"), "- [X](x.md)\n- [Y](y.md)\n");
    await a.sync();
    for (const n of readdirSync(dir)) rmSync(join(dir, n));

    const first = await a.sync();
    expect(codes(first)).toEqual(["memory_folder_emptied"]);
    expect(readdirSync(dir).sort()).toEqual(["MEMORY.md", "x.md", "y.md"]);
    expect(codes(await a.sync())).toEqual([]);
    b.project("proj");
    await b.sync();
    expect(read(join(claudeNative(b, "proj"), "x.md"))).toBe(fact("x"));
  });

  it("a project with no memory folder yet is restored into a checkout session hooks recorded, with no search_roots", async () => {
    const { a, b } = pair();
    const origin = (p: string) => (g(p, "init", "-q"), g(p, "remote", "add", "origin", "git@github.com:o/proj.git"), p);
    put(join(a.claude(origin(a.project("proj"))), "a.md"), fact("a"));
    await a.sync();
    const projB = origin(b.project("proj"));
    put(join(b.home, ".config", NAME, "owned.json"), JSON.stringify({ keys: { "seen:github.com/o/proj": JSON.stringify({ path: projB }) } }));
    await b.sync();
    expect(read(join(claudeNative(b, "proj"), "a.md"))).toBe(fact("a"));
  });

  it("a project that gains the other device's remote is re-keyed there, and both devices converge", async () => {
    const { a, b } = pair();
    const projA = a.project("proj");
    const projB = b.project("proj");
    const origin = (p: string) => (g(p, "init", "-q"), g(p, "remote", "add", "origin", "git@github.com:o/proj.git"));
    origin(projB);
    const ca = a.claude(projA);
    const cb = b.claude(projB);
    put(join(ca, "a.md"), fact("a"));
    put(join(cb, "b.md"), fact("b"));
    const t0 = Date.now();
    const at = (min: number) => ({ now: () => new Date(t0 + min * 60_000) });
    await a.sync(at(0));
    await b.sync(at(0));
    expect(codes(await a.sync(at(0)))).toEqual([]);

    origin(projA);
    const last: string[][] = [];
    for (let i = 1; i <= 3; i++) for (const d of [a, b]) last.push(codes(await d.sync(at(5 * i + 1))));
    expect(last.slice(-2)).toEqual([[], []]);
    for (const dir of [ca, cb]) expect([read(join(dir, "a.md")), read(join(dir, "b.md"))]).toEqual([fact("a"), fact("b")]);
  });

  describe("devices that key one project differently", () => {
    const origin = (p: string) => (g(p, "init", "-q"), g(p, "remote", "add", "origin", "git@github.com:o/proj.git"));
    const t0 = Date.now();
    const at = (min: number) => ({ now: () => new Date(t0 + min * 60_000) });
    async function rounds(devs: Dev[], from: number, n: number) {
      const out: string[][] = [];
      for (let i = 0; i < n; i++) for (const d of devs) out.push(codes(await d.sync(at(from + 6 * i))));
      return out;
    }

    async function splitThenFix() {
      const { bare, a, b } = pair();
      const projA = a.project("proj");
      origin(b.project("proj"));
      const ca = a.claude(projA);
      const cb = b.claude(join(b.home, "proj"));
      put(join(ca, "x.md"), fact("from a"));
      put(join(cb, "x.md"), fact("from b"));
      expect((await rounds([a, b], 0, 2)).at(-1)).toEqual(["memory_key_mismatch"]);
      origin(projA);
      return { bare, a, b, ca, cb };
    }

    it("a mismatch clears once the origin is fixed, even when the resolver merged the colliding fact", async () => {
      const { a, b, ca, cb } = await splitThenFix();
      expect((await rounds([a, b], 10, 3)).slice(-2)).toEqual([[], []]);
      expect([read(join(ca, "x.md")), read(join(cb, "x.md"))]).toEqual([MERGED, MERGED]);
    });

    it("a device that joins later gets one folder for the project and no report", async () => {
      const { bare, a, b } = await splitThenFix();
      await rounds([a, b], 10, 3);
      const c = device("c", bare);
      const projC = c.project("proj");
      origin(projC);
      c.claude(projC);
      expect(codes(await c.sync(at(40)))).toEqual([]);
      const folders = readdirSync(join(c.home, ".claude/projects"));
      expect(folders).toHaveLength(1);
      expect(read(join(c.home, ".claude/projects", folders[0]!, "memory/x.md"))).toBe(MERGED);
    });

    it("a device that re-keys away alone leaves the other reporting until it agrees again", async () => {
      const { a, b } = pair();
      const projA = a.project("proj");
      const projB = b.project("proj");
      origin(projA);
      origin(projB);
      const ca = a.claude(projA);
      const cb = b.claude(projB);
      put(join(ca, "x.md"), fact("x"));
      expect((await rounds([a, b], 0, 2)).at(-1)).toEqual([]);

      g(projA, "remote", "remove", "origin");
      put(join(cb, "y.md"), fact("y from b"));
      const split = await rounds([a, b], 10, 3);
      expect(split.filter((_, i) => i % 2 === 1).slice(-2)).toEqual([["memory_key_mismatch"], ["memory_key_mismatch"]]);
      expect(split.filter((_, i) => i % 2 === 0).slice(-2)).toEqual([[], []]);
      expect(read(join(ca, "y.md"))).toBeNull();

      g(projA, "remote", "add", "origin", "git@github.com:o/proj.git");
      expect((await rounds([a, b], 30, 3)).slice(-2)).toEqual([[], []]);
      expect(read(join(ca, "y.md"))).toBe(fact("y from b"));
    });
  });

  it("a deletion that races the other device's edit loses to the edit, and a later edit stays in place", async () => {
    const { a, b } = pair();
    const fallback: Runner = async () => ({ status: 1, stdout: "", stderr: "" });
    const ca = a.claude(a.project("proj"));
    const cb = b.claude(b.project("proj"));
    put(join(ca, "x.md"), fact("v1"));
    await a.sync({ run: fallback });
    await b.sync({ run: fallback });
    put(join(cb, "x.md"), fact("edit b1"));
    await b.sync({ run: fallback });
    rmSync(join(ca, "x.md"));
    const later = Date.now() + 60_000;
    await a.sync({ run: fallback, now: () => new Date(later) });
    expect(g(a.clone, "ls-files", ".conflicts")).toBe("");
    expect(read(join(ca, "x.md"))).toBe(fact("edit b1"));

    put(join(cb, "x.md"), fact("edit b2"));
    await b.sync({ run: fallback, now: () => new Date(later + 60_000) });
    expect(read(join(cb, "x.md"))).toBe(fact("edit b2"));
    expect(g(b.clone, "show", "HEAD:claude/home/proj/x.md") + "\n").toBe(fact("edit b2"));
  });

  it("a clone under core.autocrlf=true keeps LF bytes, so an index merge lists each line once", async () => {
    const { a, b } = pair();
    put(join(b.home, "gitconfig"), "[core]\n\tautocrlf = true\n");
    const ca = a.claude(a.project("proj"));
    const cb = b.claude(b.project("proj"));
    put(join(ca, "x.md"), fact("x"));
    put(join(ca, "MEMORY.md"), "- [X](x.md)\n");
    await a.sync();
    await b.sync();
    put(join(ca, "y.md"), fact("y"));
    put(join(ca, "MEMORY.md"), "- [X](x.md)\n- [Y](y.md)\n");
    await a.sync();
    put(join(cb, "z.md"), fact("z"));
    await b.sync({ beforePush: async () => put(join(cb, "MEMORY.md"), "- [X](x.md)\n- [Z](z.md)\n") });
    await b.sync();
    expect(g(b.clone, "show", "HEAD:claude/home/proj/MEMORY.md").split("\n").filter((l) => l.includes("(x.md)"))).toHaveLength(1);
    for (const f of readdirSync(cb)) expect(read(join(cb, f))).not.toContain("\r");
  });

  it("a rejected push is retried from fetch", async () => {
    const { bare, a } = pair();
    const proj = a.project("proj");
    put(join(a.claude(proj), "x.md"), fact("a"));
    const other = join(root, "other");
    git(root, "clone", "-q", bare, other);
    let calls = 0;
    const beforePush = async () => {
      if (calls++ > 0) return;
      put(join(other, "claude/home/proj/y.md"), fact("b"));
      git(other, "add", "-A");
      git(other, "commit", "-q", "-m", "b");
      git(other, "push", "-q", "origin", "HEAD:main");
    };

    const r = await a.sync({ beforePush });
    expect(r.needsYou).toEqual([]);
    expect(calls).toBe(2);
    expect(g(bare, "ls-tree", "-r", "--name-only", "main").split("\n")).toEqual(
      expect.arrayContaining(["claude/home/proj/x.md", "claude/home/proj/y.md"]),
    );
    expect(read(join(claudeNative(a, "proj"), "y.md"))).toBe(fact("b"));
  });

  it("a signal aborted during the fetch returns before any merge or push and says why", async () => {
    const fwd = (p: string) => p.replace(/\\/g, "/");
    const bare = join(root, "central.git");
    bareRepo("central", remoteToml(fwd(bare)));
    const a = device("a", bare);
    const proj = a.project("proj");
    put(join(a.claude(proj), "x.md"), fact("a"));
    const before = g(bare, "rev-parse", "main");
    const dir = tempDir();
    const marker = join(dir, "started");
    const script = join(dir, "slow-upload-pack.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1"); setTimeout(() => {}, 10000);\n`);
    g(a.clone, "config", "remote.origin.uploadpack", `"${fwd(process.execPath)}" "${fwd(script)}"`);
    const stop = new AbortController();
    const running = a.sync({ signal: stop.signal });
    for (let i = 0; i < 2500 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(marker)).toBe(true);
    const abortedAt = Date.now();
    stop.abort();
    const r = await running;
    expect(Date.now() - abortedAt).toBeLessThan(5000);
    expect(r.needsYou).toEqual([]);
    expect(r.unchanged.map((u) => u.reason_code)).toEqual(["memory_sync_stopped"]);
    expect(g(bare, "rev-parse", "main")).toBe(before);
    expect(g(a.clone, "log", "--merges", "--format=%H")).toBe("");
  });

  it("a clone left mid-merge is aborted and re-merged without committing markers", async () => {
    const { a, b } = pair();
    const projA = a.project("proj");
    b.project("proj");
    put(join(a.claude(projA), "x.md"), fact("v1"));
    await a.sync();
    await b.sync();
    put(join(claudeNative(a, "proj"), "x.md"), fact("v2 from a"));
    await a.sync();

    put(join(b.clone, "claude/home/proj/x.md"), fact("v3 in b's clone"));
    g(b.clone, "-c", "user.name=b", "-c", "user.email=b@x", "commit", "-qam", "b local");
    g(b.clone, "fetch", "-q", "origin");
    expect(() => g(b.clone, "-c", "user.name=b", "-c", "user.email=b@x", "merge", "-q", "origin/main")).toThrow();
    expect(existsSync(join(b.clone, ".git/MERGE_HEAD"))).toBe(true);
    expect(read(join(b.clone, "claude/home/proj/x.md"))).toContain("<<<<<<<");

    const r = await b.sync();
    expect(r.needsYou).toEqual([]);
    expect(committedMarkers(b.clone)).toEqual([]);
    expect(read(join(claudeNative(b, "proj"), "x.md"))).toBe(MERGED);
  });

  it("an index.lock left by a killed git is cleared once it is old", async () => {
    const { bare, a } = pair();
    const ca = a.claude(a.project("proj"));
    put(join(ca, "x.md"), fact("x"));
    await a.sync();
    const lock = join(a.clone, ".git", "index.lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 3 * 60_000);
    utimesSync(lock, old, old);
    put(join(ca, "y.md"), fact("y"));
    expect((await a.sync()).needsYou).toEqual([]);
    expect(g(bare, "show", "main:claude/home/proj/y.md") + "\n").toBe(fact("y"));
  });

  it("an unresolved folder is reported by memory status, not by sync", async () => {
    const { a } = pair();
    mkdirSync(join(a.home, ".pi/agent/memory/--nowhere--"), { recursive: true });
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    const later = () => new Date(t0 + 11 * 60_000);
    await a.sync({ now: () => new Date(t0) });
    expect(codes(await a.sync({ now: later }))).toEqual([]);
    expect(codes(await memoryStatus({ clock: later }))).toEqual(["memory_folder_unresolved"]);
  });

  it("a store whose root is missing on a device is skipped quietly and shown by status", async () => {
    const { a } = pair();
    rmSync(join(a.home, ".pi/agent/memory"), { recursive: true, force: true });
    expect(codes(await a.sync())).toEqual([]);
    const r = await memoryStatus({});
    const pi = "stores" in r ? r.stores.find((s) => s.id === "pi") : undefined;
    expect(pi?.skipped).toMatch(/does not exist/);
  });

  it("one store's bad spec does not stop the other", async () => {
    const { a, b } = pair(BROKEN_PI);
    const projA = a.project("proj");
    b.project("proj");
    put(join(a.claude(projA), "x.md"), fact("claude only"));

    const ra = await a.sync();
    expect(codes(ra)).toEqual(["memory_store_skipped"]);
    await b.sync();
    expect(read(join(claudeNative(b, "proj"), "x.md"))).toBe(fact("claude only"));
  });

  it("memory pulled while a store's spec was broken reaches that store once the spec is fixed", async () => {
    const { a, b } = pair();
    const piA = a.pi(a.project("proj"));
    const piB = b.pi(b.project("proj"));
    put(join(piA, "MEMORY.md"), "- [X](x.md)\n");
    await a.sync();
    await b.sync();
    expect(read(join(piB, "MEMORY.md"))).toBe("- [X](x.md)\n");
    put(join(piA, "y.md"), fact("y"));
    await a.sync();

    const setToml = (text: string) => {
      writeFileSync(join(b.clone, "memory.toml"), text);
      g(b.clone, "-c", "user.name=b", "-c", "user.email=b@x", "commit", "-qam", "toml");
    };
    const good = read(join(b.clone, "memory.toml"))!;
    setToml(good.replace(PI_SPEC, BROKEN_PI));
    expect(codes(await b.sync())).toEqual(["memory_store_skipped"]);
    expect(read(join(piB, "y.md"))).toBeNull();
    setToml(good);
    expect((await b.sync()).needsYou).toEqual([]);
    expect(read(join(piB, "y.md"))).toBe(fact("y"));
  });

  it("a native file copy out cannot write is left for the next pass while the rest of the store goes on", async () => {
    const { a, b } = pair();
    const claudeA = a.claude(a.project("proj"));
    const otherA = a.claude(a.project("other"));
    b.project("proj");
    b.project("other");
    put(join(claudeA, "x.md"), fact("v1"));
    await a.sync();
    await b.sync();
    put(join(claudeA, "y.md"), fact("y"));
    put(join(otherA, "w.md"), fact("w"));
    await a.sync();

    const claudeB = claudeNative(b, "proj");
    chmodSync(claudeB, 0o555);
    try {
      const r = await b.sync();
      expect(r.needsYou).toEqual([]);
      expect(r.unchanged.find((u) => u.reason_code === "memory_copy_out_failed")?.items).toEqual([join(claudeB, "y.md")]);
      expect(read(join(claudeNative(b, "other"), "w.md"))).toBe(fact("w"));
      expect(read(join(claudeB, "y.md"))).toBeNull();
    } finally {
      chmodSync(claudeB, 0o755);
    }
    expect((await b.sync()).needsYou).toEqual([]);
    expect(read(join(claudeB, "y.md"))).toBe(fact("y"));
  });

  it("a native file copy out fails to write on three passes in a row is reported under needs_you and still retried", async () => {
    const { a, b } = pair();
    const claudeA = a.claude(a.project("proj"));
    b.project("proj");
    put(join(claudeA, "x.md"), fact("x"));
    await a.sync();
    await b.sync();
    put(join(claudeA, "y.md"), fact("y"));
    await a.sync();

    const claudeB = claudeNative(b, "proj");
    const y = join(claudeB, "y.md");
    chmodSync(claudeB, 0o555);
    try {
      for (let i = 0; i < 2; i++) expect((await b.sync()).needsYou).toEqual([]);
      const r = await b.sync();
      expect(codes(r)).toEqual(["memory_copy_out_failed"]);
      expect(r.needsYou[0]!.action).toContain(y);
    } finally {
      chmodSync(claudeB, 0o755);
    }
    expect((await b.sync()).needsYou).toEqual([]);
    expect(read(y)).toBe(fact("y"));
    expect((await b.sync()).needsYou).toEqual([]);
  });

  it("an unreachable central keeps the local commit and reports it without a journal event", async () => {
    const bare = bareRepo("central", `central = "remote:http://127.0.0.1:1/memory.git"\n[devices.a]\n${PI_SPEC}`);
    const a = device("a", bare);
    put(join(a.claude(a.project("proj")), "x.md"), fact("offline"));

    const r = await a.sync();
    expect(r.status).toBe("no_change");
    expect(r.needsYou).toEqual([]);
    expect(r.unchanged.map((u) => u.reason_code)).toContain("memory_central_unreachable");
    expect(g(a.clone, "show", "HEAD:claude/home/proj/x.md") + "\n").toBe(fact("offline"));
    expect(existsSync(join(a.home, ".config", NAME, "journal.jsonl"))).toBe(false);
  });
});
