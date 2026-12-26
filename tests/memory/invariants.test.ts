import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { DEFAULT_EXCLUDE_PATHS, parseMemoryConfig } from "../../src/memory/config.js";
import { copyIn, copyOut, type CloneHistory, type Collision } from "../../src/memory/copy.js";
import { discover } from "../../src/memory/discover.js";
import {
  decideFallback, mergeFetched, mergeIndex, type ConflictInput, type Resolution,
} from "../../src/memory/merge.js";
import { applyFallback, resolveConflict } from "../../src/memory/resolver.js";
import type { FolderStoreSpec } from "../../src/memory/spec.js";
import { loadMemoryState, type MemoryState } from "../../src/memory/state.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { memorySync, type MemorySyncDeps } from "../../src/memory/sync.js";
import { fromTemplate, git, tempDir } from "../helpers/git.js";
import { gitBin } from "../../src/git.js";

const mirrorFault = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/memory/merge.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/memory/merge.js")>();
  return {
    ...real,
    mergeFetched: (clone: string, ref: string, ...rest: unknown[]) =>
      mirrorFault.on && ref.includes("/mirror/")
        ? Promise.reject(new Error("fatal: Unable to create index.lock: File exists"))
        : (real.mergeFetched as (...a: unknown[]) => ReturnType<typeof real.mergeFetched>)(clone, ref, ...rest),
  };
});

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, text: string | Buffer) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const tomlStr = (s: string) => JSON.stringify(s.replace(/\\/g, "/"));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const g = (cwd: string, ...args: string[]) =>
  execFileSync(gitBin(), args, { cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
const fact = (body: string) => `---\nname: x\ndescription: d\n---\n${body}\n`;
const MERGED = fact("merged");

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
  mirrorFault.on = false;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("mergeFetched: a modify/delete conflict keeps the edit", () => {
  const dir = "claude/github.com%2Fo%2Fr";
  let a: string;
  let b: string;
  const commit = (clone: string, msg: string, push = false) => {
    g(clone, "add", "-A");
    g(clone, "commit", "-q", "-m", msg);
    if (push) g(clone, "push", "-q", "origin", "main");
  };
  const merge = (resolve: (c: ConflictInput) => Promise<Resolution>, fallback = (_c: ConflictInput) => "") => {
    g(a, "fetch", "-q", "origin");
    return mergeFetched(a, "origin/main", resolve, fallback);
  };

  beforeEach(() => {
    fromTemplate(JSON.stringify(["memory-invariants", dir]), root, (d) => {
      const bare = join(d, "bare.git");
      g(d, "init", "-q", "--bare", "-b", "main", bare);
      const seed = join(d, "seed");
      g(d, "init", "-q", "-b", "main", seed);
      g(seed, "remote", "add", "origin", bare);
      g(seed, "config", "user.name", "seed");
      g(seed, "config", "user.email", "s@e.com");
      put(join(seed, dir, "fact.md"), "base\n");
      commit(seed, "seed", true);
      for (const name of ["a", "b"]) g(d, "clone", "-q", "-c", `user.name=${name}`, "-c", `user.email=${name}@e.com`, bare, join(d, name));
    });
    [a, b] = [join(root, "a"), join(root, "b")];
    for (const repo of [join(root, "seed"), a, b]) g(repo, "remote", "set-url", "origin", join(root, "bare.git"));
  });

  it.each([
    ["theirs deleted", "ours\n", async () => { g(b, "rm", "-q", `${dir}/fact.md`); commit(b, "b delete", true); }, async () => { put(join(a, dir, "fact.md"), "ours\n"); commit(a, "a edit"); }],
    ["ours deleted", "theirs\n", async () => { put(join(b, dir, "fact.md"), "theirs\n"); commit(b, "b edit", true); }, async () => { g(a, "rm", "-q", `${dir}/fact.md`); commit(a, "a delete"); }],
  ])("%s", async (_n, want, remote, local) => {
    await local();
    await remote();
    const resolve = vi.fn(async (): Promise<Resolution> => ({ kind: "merged", text: "resolver output\n" }));
    const fallback = vi.fn(() => "");
    const r = await merge(resolve, fallback);
    expect(resolve).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(read(join(a, dir, "fact.md"))).toBe(want);
    expect(r.resolved).toEqual([`${dir}/fact.md`]);
    expect(r.fellBack).toEqual([]);
    expect(existsSync(join(a, ".conflicts"))).toBe(false);
    expect(g(a, "status", "--porcelain")).toBe("");
  });
});

describe("resolveConflict and the fallback policy", () => {
  const input: ConflictInput = {
    store: "claude", key: "proj", file: "pref.md", base: fact("old"), ours: fact("ours"), theirs: fact("theirs"),
    oursDevice: "pro", theirsDevice: "workstation",
    oursTime: "2026-11-07T10:00:00+00:00", theirsTime: "2026-11-07T11:00:00+00:00",
  };
  const cfg = { command: ["claude", "-p"], timeoutS: 5 };
  const now = new Date("2026-11-07T15:30:00Z");

  it.each([
    ["ours is deleted", { ours: null }, fact("theirs")],
    ["theirs is deleted", { theirs: null }, fact("ours")],
  ])("resolveConflict keeps the live edit without running the command when %s", async (_n, over, text) => {
    const run = vi.fn<Runner>(async () => ({ status: 0, stdout: "DELETE\n", stderr: "" }));
    expect(await resolveConflict({ ...input, ...over }, cfg, run)).toEqual({ kind: "merged", text });
    expect(run).not.toHaveBeenCalled();
  });

  it("resolveConflict never turns a DELETE reply into a deletion", async () => {
    const run: Runner = async () => ({ status: 0, stdout: "DELETE\n", stderr: "" });
    expect(await resolveConflict(input, cfg, run)).toEqual({ kind: "fallback", reason: "resolver replied DELETE, which is not allowed" });
  });

  it.each([
    ["the newer side deleted", { theirs: null, theirsTime: "2026-11-08T00:00:00+00:00" }, input.ours],
    ["the older side deleted", { ours: null }, input.theirs],
    ["the older side deleted and has no time", { ours: null, oursTime: "garbage" }, input.theirs],
  ])("decideFallback and applyFallback keep the live edit when %s", (_n, over, kept) => {
    const merged = { ...input, ...over };
    expect(decideFallback(merged)).toEqual({ kept, displaced: null });
    const clone = tempDir();
    expect(applyFallback(clone, merged, "pro", now)).toBe("");
    expect(readFileSync(join(clone, "claude", "proj", "pref.md"), "utf8")).toBe(kept);
    expect(existsSync(join(clone, ".conflicts"))).toBe(false);
  });

  it("decideFallback with both sides gone keeps nothing, and with both live displaces the older side", () => {
    expect(decideFallback({ ...input, ours: null, theirs: null })).toEqual({ kept: null, displaced: null });
    expect(decideFallback(input)).toEqual({ kept: input.theirs, displaced: { content: input.ours, device: "pro" } });
    expect(decideFallback({ ...input, oursTime: "2026-11-07T12:00:00+00:00" })).toEqual({
      kept: input.ours, displaced: { content: input.theirs, device: "workstation" },
    });
  });
});

describe("copyIn on a folder store", () => {
  const NOW = new Date("2026-11-07T15:30:00Z");
  const nowhere = async () => null;
  let dir: string;
  let clone: string;
  let spec: FolderStoreSpec;
  let state: MemoryState;
  let env: Record<string, string>;

  const native = (name: string) => join(dir, "pi", name);
  const cloneFile = (rel: string) => join(clone, "pi/home%2Fa", rel);
  function mapFolder(name: string, key = "home/a") {
    const folder = native(name);
    mkdirSync(folder, { recursive: true });
    state.folders[`pi:${folder}`] = { store: "pi", folder, key, status: "mapped", firstSeen: NOW.toISOString() };
    return folder;
  }
  // A clone history made of the versions the test names, standing in for git log.
  function history(versions: Record<string, string[]>, changedAt: number | null = null): CloneHistory & { edits: Map<string, number> } {
    const edits = new Map<string, number>();
    const has = (rel: string, text: string) => (versions[rel] ?? []).includes(text);
    return {
      edits,
      lastChanged: async () => changedAt,
      hadVersion: async (rel, data) => has(rel, data.toString("utf8")),
      readVersion: async (rel, hash) => {
        const found = (versions[rel] ?? []).find((t) => sha256(t) === hash);
        return found === undefined ? null : Buffer.from(found);
      },
      onEditTime: (rel, ms) => void edits.set(rel, ms),
    };
  }
  const sync = (names: string[], files: Record<string, string>) => {
    const folders = names.map((n) => mapFolder(n));
    for (const f of folders) for (const [rel, text] of Object.entries(files)) put(join(f, rel), text);
    return folders;
  };

  beforeEach(() => {
    dir = tempDir();
    clone = join(dir, "clone");
    mkdirSync(clone);
    env = { HOME: join(dir, "home"), USERPROFILE: join(dir, "home") };
    spec = {
      kind: "folders", id: "pi", root: join(dir, "pi"), folders: "*",
      project: { strategy: "file", path: "{folder}/.project" },
      folderFor: { template: "{root}/{slug}", slug: { replace: [["[^A-Za-z0-9]", "-"]] } },
      index: "MEMORY.md", exclude: [], enabled: true, conflicts: "resolver",
    };
    state = loadMemoryState(join(dir, "memory.json"));
  });

  it("a native delete over an unseen clone edit keeps the edit and copy out restores it natively", async () => {
    const [a] = sync(["a"], { "sub/fact.md": "one" });
    await copyIn(clone, [spec], state, NOW, "laptop");
    put(cloneFile("sub/fact.md"), "remote edit");
    rmSync(join(a!, "sub/fact.md"));

    const out = await copyIn(clone, [spec], state, NOW, "laptop");
    expect(out.conflicts).toEqual([]);
    expect(read(cloneFile("sub/fact.md"))).toBe("remote edit");
    expect(out.changed).toEqual(["pi/home%2Fa/sub/fact.md"]);

    await copyOut(clone, out.changed, [spec], state, env, nowhere);
    expect(read(join(a!, "sub/fact.md"))).toBe("remote edit");
  });

  it("non-overlapping native and clone edits merge with merge3 and never reach the resolver", async () => {
    const base = "a\nb\nc\nd\ne\n";
    const [a] = sync(["a"], { "sub/fact.md": base });
    const h = history({ "pi/home%2Fa/sub/fact.md": [base] });
    await copyIn(clone, [spec], state, NOW, "laptop", undefined, h);
    put(cloneFile("sub/fact.md"), "a\nb\nc\nd\nE\n");
    put(join(a!, "sub/fact.md"), "A\nb\nc\nd\ne\n");

    const collide = vi.fn(async (_c: Collision) => "resolver output");
    const out = await copyIn(clone, [spec], state, NOW, "laptop", collide, h);
    expect(collide).not.toHaveBeenCalled();
    expect(out.conflicts).toEqual([]);
    expect(read(cloneFile("sub/fact.md"))).toBe("A\nb\nc\nd\nE\n");
    expect(h.edits.get("pi/home%2Fa/sub/fact.md")).toBe(NOW.getTime());
  });

  it("an unbased older native ancestor fast-forwards to the newer clone without the resolver or a conflict copy", async () => {
    const [a] = sync(["a"], {});
    put(join(a!, "sub/fact.md"), "old");
    utimesSync(join(a!, "sub/fact.md"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    put(cloneFile("sub/fact.md"), "new");
    const h = history({ "pi/home%2Fa/sub/fact.md": ["old", "new"] }, Date.parse("2026-06-01T00:00:00Z"));

    const collide = vi.fn(async (_c: Collision) => "resolver output");
    const out = await copyIn(clone, [spec], state, NOW, "laptop", collide, h);
    expect(collide).not.toHaveBeenCalled();
    expect(out.conflicts).toEqual([]);
    expect(existsSync(join(clone, ".conflicts"))).toBe(false);
    expect(read(cloneFile("sub/fact.md"))).toBe("new");
    expect(out.changed).toEqual(["pi/home%2Fa/sub/fact.md"]);

    await copyOut(clone, out.changed, [spec], state, env, nowhere);
    expect(read(join(a!, "sub/fact.md"))).toBe("new");
  });

  it("an unbased native file written after the clone's latest change is still an edit", async () => {
    const [a] = sync(["a"], {});
    put(join(a!, "sub/fact.md"), "old");
    utimesSync(join(a!, "sub/fact.md"), new Date("2026-09-01T00:00:00Z"), new Date("2026-09-01T00:00:00Z"));
    put(cloneFile("sub/fact.md"), "new");
    const h = history({ "pi/home%2Fa/sub/fact.md": ["old", "new"] }, Date.parse("2026-06-01T00:00:00Z"));
    const collide = vi.fn(async (_c: Collision) => "kept by resolver");
    await copyIn(clone, [spec], state, NOW, "laptop", collide, h);
    expect(collide).toHaveBeenCalledTimes(1);
  });

  describe("two worktrees of one project", () => {
    const base = "a\nb\nc\nd\ne\n";
    const rel = "pi/home%2Fa/sub/fact.md";

    async function twoEdited(first: string, second: string) {
      const [w1, w2] = sync(["w1", "w2"], { "sub/fact.md": base });
      const h = history({ [rel]: [base] });
      await copyIn(clone, [spec], state, NOW, "laptop", undefined, h);
      put(join(w1!, "sub/fact.md"), first);
      put(join(w2!, "sub/fact.md"), second);
      utimesSync(join(w1!, "sub/fact.md"), new Date("2026-11-07T10:00:00Z"), new Date("2026-11-07T10:00:00Z"));
      utimesSync(join(w2!, "sub/fact.md"), new Date("2026-11-07T11:00:00Z"), new Date("2026-11-07T11:00:00Z"));
      return h;
    }

    it("non-overlapping edits merge with merge3", async () => {
      const h = await twoEdited("A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n");
      const collide = vi.fn(async (_c: Collision) => "resolver output");
      const out = await copyIn(clone, [spec], state, NOW, "laptop", collide, h);
      expect(collide).not.toHaveBeenCalled();
      expect(out.conflicts).toEqual([]);
      expect(read(cloneFile("sub/fact.md"))).toBe("A\nb\nc\nd\nE\n");
    });

    it("overlapping edits go to the resolver with the base, not straight to .conflicts", async () => {
      const h = await twoEdited("first\nb\nc\nd\ne\n", "second\nb\nc\nd\ne\n");
      const seen: Collision[] = [];
      const collide = async (c: Collision) => (seen.push(c), "resolved\nb\nc\nd\ne\n");
      const out = await copyIn(clone, [spec], state, NOW, "laptop", collide, h);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        store: "pi", key: "home/a", file: "sub/fact.md", base, native: "second\nb\nc\nd\ne\n", clone: "first\nb\nc\nd\ne\n", theirsDevice: "laptop",
      });
      expect(out.conflicts).toEqual([]);
      expect(existsSync(join(clone, ".conflicts"))).toBe(false);
      expect(read(cloneFile("sub/fact.md"))).toBe("resolved\nb\nc\nd\ne\n");
    });

    it("overlapping edits with no resolver hook still keep the older copy under .conflicts", async () => {
      const h = await twoEdited("first\nb\nc\nd\ne\n", "second\nb\nc\nd\ne\n");
      const out = await copyIn(clone, [spec], state, NOW, "laptop", undefined, h);
      expect(out.conflicts).toHaveLength(1);
      expect(read(cloneFile("sub/fact.md"))).toBe("second\nb\nc\nd\ne\n");
      expect(read(join(clone, out.conflicts[0]!))).toBe("first\nb\nc\nd\ne\n");
    });
  });

  it("MEMORY.md resolves after fact deletions, so a deleted fact is pruned from the merged index", async () => {
    const [a] = sync(["a"], { "MEMORY.md": "- [X](x.md)\n- [Y](y.md)\n", "x.md": "x", "y.md": "y" });
    await copyIn(clone, [spec], state, NOW, "laptop");
    put(cloneFile("MEMORY.md"), "- [X](x.md)\n- [Y](y.md)\n- [Z](z.md)\n");
    put(cloneFile("z.md"), "z");
    rmSync(join(a!, "y.md"));
    put(join(a!, "MEMORY.md"), "- [X](x.md)\n");

    const collide = async (c: Collision) => {
      if (c.file !== "MEMORY.md") return c.clone;
      const present = readdirSync(join(clone, "pi/home%2Fa")).filter((n) => n !== "MEMORY.md");
      return mergeIndex(c.native ?? "", c.clone, new Set(present));
    };
    const out = await copyIn(clone, [spec], state, NOW, "laptop", collide);
    expect(existsSync(cloneFile("y.md"))).toBe(false);
    expect(read(cloneFile("MEMORY.md"))).toBe("- [X](x.md)\n- [Z](z.md)\n");
    expect(out.changed).toContain("pi/home%2Fa/MEMORY.md");
    expect(out.changed).toContain("pi/home%2Fa/y.md");
  });
});

describe("mergeIndex", () => {
  it("keeps one entry per file when the two sides edit its description", () => {
    const ours = "# Memory\n- [X](x.md) - new words\n- [Y](y.md)\n";
    const theirs = "# Memory\n- [X](x.md) - old words\n- [Y](y.md)\n- [Z](z.md)\n";
    const all = new Set(["x.md", "y.md", "z.md"]);
    const m1 = mergeIndex(ours, theirs, all);
    expect(m1).toBe("# Memory\n- [X](x.md) - new words\n- [Y](y.md)\n- [Z](z.md)\n");
    expect(mergeIndex(m1, m1, all)).toBe(m1);
  });
});

describe("DEFAULT_EXCLUDE_PATHS", () => {
  it("excludes the macOS per-user temp roots", () => {
    expect(DEFAULT_EXCLUDE_PATHS).toEqual(expect.arrayContaining(["/var/folders/**", "/private/var/folders/**"]));
    expect(parseMemoryConfig('central = "device:hub"\n').excludePaths).toEqual(expect.arrayContaining(["/var/folders/**", "/private/var/folders/**"]));
  });
});

describe("discover across CLAUDE_CONFIG_DIR roots", () => {
  const T0 = new Date("2026-01-01T00:00:00Z");
  let dir: string;
  let home: string;
  let state: MemoryState;
  const spec = (r: string): FolderStoreSpec => ({
    kind: "folders", id: "pi", root: r, folders: "*", project: { strategy: "file", path: "{folder}/.project" },
    folderFor: { template: "{root}/{slug}", slug: { replace: [["[^A-Za-z0-9]", "-"]] } }, index: "MEMORY.md", exclude: [], enabled: true, conflicts: "resolver",
  });
  const cfgFor = (r: string) => ({ ...parseMemoryConfig('central = "device:hub"\n'), stores: [spec(r)], excludePaths: [] });
  const project = (name: string) => {
    const p = join(home, name);
    mkdirSync(p, { recursive: true });
    return p;
  };
  const folderIn = (r: string, name: string, proj: string) => {
    const f = join(r, name);
    put(join(f, ".project"), proj);
    return f;
  };

  beforeEach(() => {
    resetProjectCache();
    dir = tempDir();
    home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    state = loadMemoryState(join(dir, "memory.json"));
  });

  it("drops folders mapped under another root once the store root moves, and deleted ones under the active root", async () => {
    const rootA = join(dir, "rootA");
    const rootB = join(dir, "rootB");
    const env = { HOME: home, USERPROFILE: home };
    const fa = folderIn(rootA, "pa", project("pa"));
    const fb = folderIn(rootB, "pb", project("pb"));

    await discover(cfgFor(rootA), state, env, T0);
    expect(Object.values(state.folders).map((f) => f.folder)).toEqual([fa]);
    await discover(cfgFor(rootB), state, env, new Date(T0.getTime() + 60_000));
    expect(Object.values(state.folders).map((f) => f.folder)).toEqual([fb]);

    rmSync(fb, { recursive: true });
    await discover(cfgFor(rootB), state, env, new Date(T0.getTime() + 120_000));
    expect(Object.values(state.folders)).toEqual([]);
  });
});

describe("memorySync", { timeout: 60_000 }, () => {
  const noop: Runner = async () => ({ status: 1, stdout: "", stderr: "" });
  const dropDefaults = `paths = ["!%TEMP%/**", "!/tmp/**", "!/private/tmp/**", "!/var/folders/**", "!/private/var/folders/**"]`;

  interface Dev {
    name: string;
    home: string;
    clone: string;
    stateFile: string;
    native: (project: string) => string;
    sync: (extra?: Partial<MemorySyncDeps>) => ReturnType<typeof memorySync>;
  }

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

  function device(name: string, bare: string, run: Runner = noop): Dev {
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
      stateFile: join(home, ".config", NAME, "memory.json"),
      native: (project) => {
        const dir = join(home, project);
        mkdirSync(dir, { recursive: true });
        const slugDir = join(claudeDir, "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
        put(join(slugDir, "s.jsonl"), JSON.stringify({ cwd: dir }) + "\n");
        mkdirSync(join(slugDir, "memory"), { recursive: true });
        return join(slugDir, "memory");
      },
      sync: (extra = {}) => {
        Object.assign(process.env, vars);
        resetProjectCache();
        return memorySync({ env, run, ...extra });
      },
    };
  }

  function pair(run: Runner = noop) {
    const bare = join(root, "central.git");
    bareRepo(
      "central",
      `central = ${tomlStr(`remote:${bare}`)}\n[devices.a]\n[devices.b]\n[exclude]\n${dropDefaults}\n[resolver]\ncommand = ["stub-resolver"]\ntimeout_s = 5\n`,
    );
    return { bare, a: device("a", bare, run), b: device("b", bare, run) };
  }

  const codes = (r: { needsYou: { reason_code: string }[] }) => r.needsYou.map((n) => n.reason_code);

  // Both devices hold one synced fact; the other device's edit is already merged into this clone but not yet copied to its native file.
  async function divergedPair(run: Runner) {
    const { a, b } = pair(run);
    const nativeA = a.native("proj");
    const nativeB = b.native("proj");
    put(join(nativeA, "x.md"), fact("one"));
    expect((await a.sync()).needsYou).toEqual([]);
    expect((await b.sync()).needsYou).toEqual([]);
    expect(read(join(nativeB, "x.md"))).toBe(fact("one"));

    put(join(nativeA, "x.md"), fact("from a"));
    expect((await a.sync()).needsYou).toEqual([]);
    g(b.clone, "fetch", "-q", "origin");
    g(b.clone, "merge", "--ff-only", "-q", "origin/main");
    put(join(nativeB, "x.md"), fact("from b"));
    return { a, b, nativeB };
  }

  it("checkpoints memory.json after copy in, so an interrupted pass converges without resolving again", async () => {
    const calls = vi.fn();
    const run: Runner = async () => (calls(), { status: 0, stdout: MERGED, stderr: "" });
    const { b, nativeB } = await divergedPair(run);
    const edit = fact("from b");

    let checkpoint = "";
    const interrupted = await b.sync({
      beforePush: async () => {
        checkpoint = readFileSync(b.stateFile, "utf8");
        throw new Error("interrupted before copy out");
      },
    });
    expect(codes(interrupted)).toContain("memory_sync_failed");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(JSON.parse(checkpoint).manifest[join(nativeB, "x.md")]).toBe(sha256(edit));
    // a killed process never reaches the end-of-pass save, so only the checkpoint survives
    writeFileSync(b.stateFile, checkpoint);
    expect(read(join(nativeB, "x.md"))).toBe(edit);

    calls.mockClear();
    const next = await b.sync();
    expect(next.needsYou).toEqual([]);
    expect(calls).not.toHaveBeenCalled();
    expect(read(join(nativeB, "x.md"))).toBe(MERGED);
    expect(existsSync(join(b.clone, ".conflicts"))).toBe(false);
  });

  it("a delete that races another device's edit loses to the edit on both devices, with no conflict copy", async () => {
    const calls = vi.fn();
    const run: Runner = async () => (calls(), { status: 0, stdout: "DELETE\n", stderr: "" });
    const { a, b } = pair(run);
    const nativeA = a.native("proj");
    const nativeB = b.native("proj");
    put(join(nativeA, "x.md"), fact("v1"));
    await a.sync();
    await b.sync();
    put(join(nativeB, "x.md"), fact("edit b"));
    await b.sync();
    rmSync(join(nativeA, "x.md"));

    expect((await a.sync()).needsYou).toEqual([]);
    expect(read(join(nativeA, "x.md"))).toBe(fact("edit b"));
    expect((await b.sync()).needsYou).toEqual([]);
    expect(read(join(nativeB, "x.md"))).toBe(fact("edit b"));
    expect(calls).not.toHaveBeenCalled();
    expect(existsSync(join(a.clone, ".conflicts"))).toBe(false);
    expect(existsSync(join(b.clone, ".conflicts"))).toBe(false);
  });

  it("reports a memory conflict copy under needs_you", async () => {
    const { b, nativeB } = await divergedPair(noop);
    const r = await b.sync();
    expect(codes(r)).toContain("memory_conflict_copy");
    expect(r.unchanged.map((u) => u.reason_code)).not.toContain("memory_conflict_copy");
    const copy = r.needsYou.find((n) => n.reason_code === "memory_conflict_copy")!;
    expect(copy.action).toContain(".conflicts");
    expect(copy.action).toContain("memory conflicts show");
    expect(copy.action).toMatch(/\.conflicts\/claude\/home%2Fproj\/x\.md\.[a-z]+\.\d{8}T\d{6}Z\.md/);
    const files = readdirSync(join(b.clone, ".conflicts", "claude", "home%2Fproj"));
    expect(files).toHaveLength(1);
    expect(read(join(nativeB, "x.md"))).toBe(fact("from b"));
  });

  it("a transient merge error on the mirror backs off instead of reporting divergence", async () => {
    const hubBare = join(root, "hub.git");
    const mirror = join(root, "mirror.git");
    g(root, "init", "-q", "--bare", "-b", "main", mirror);
    bareRepo(
      "hub",
      `central = "device:hub"\nmirror = ${tomlStr(mirror)}\nmirror_fallback = true\n[devices.hub]\nbare_repo = ${tomlStr(hubBare)}\n[exclude]\n${dropDefaults}\n`,
    );
    const hub = device("hub", hubBare);
    const native = hub.native("proj");
    put(join(native, "x.md"), fact("one"));
    expect((await hub.sync()).needsYou).toEqual([]);
    expect(g(mirror, "rev-parse", "main")).toBe(g(hubBare, "rev-parse", "main"));

    const third = join(root, "third");
    git(root, "clone", "-q", mirror, third);
    put(join(third, "claude/home%2Fother/y.md"), fact("third"));
    git(third, "add", "-A");
    git(third, "commit", "-q", "--author", `x <x@${NAME}>`, "-m", `${NAME}: memory from x`);
    git(third, "push", "-q", "origin", "HEAD:refs/heads/main");
    put(join(native, "x.md"), fact("two"));

    mirrorFault.on = true;
    const r = await hub.sync();
    expect(codes(r)).not.toContain("memory_mirror_diverged");
    expect(r.unchanged.map((u) => u.reason_code)).toContain("memory_mirror_failed");
    expect(loadMemoryState(hub.stateFile).mirrorDiverged).toBeUndefined();
    expect(loadMemoryState(hub.stateFile).mirrorRetry).toBeDefined();
    expect(g(hub.clone, "status", "--porcelain")).toBe("");
    expect(existsSync(join(hub.clone, ".git", "MERGE_HEAD"))).toBe(false);
  });
});
