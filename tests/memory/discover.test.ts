import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseMemoryConfig, type MemoryConfig } from "../../src/memory/config.js";
import { discover, unresolvedNeedsYou } from "../../src/memory/discover.js";
import type { FolderStoreSpec } from "../../src/memory/spec.js";
import { loadMemoryState, saveMemoryState, type MemoryState } from "../../src/memory/state.js";
import { resetProjectCache } from "../../src/memory/strategies.js";
import { tempDir } from "../helpers/git.js";

const globbed = vi.hoisted(() => [] as string[]);
vi.mock("../../src/memory/glob.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/memory/glob.js")>();
  return { ...real, globPaths: (p: string) => (globbed.push(p), real.globPaths(p)) };
});
const identity = vi.hoisted(() => ({ fn: null as null | (() => Promise<string | null>) }));
vi.mock("../../src/identity.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/identity.js")>();
  return { ...real, remoteIdentity: (dir: string) => identity.fn?.() ?? real.remoteIdentity(dir) };
});

const PI_TOML = (root: string) => `
central = "device:hub"
[stores.claude]
enabled = false
[stores.pi]
enabled = true
root = "${root}/pi/memory"
folders = "*"
project = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\\\\\]", ""], ["[/\\\\\\\\:]", "-"]], prefix = "--", suffix = "--" } }
`;

let dir: string;
let home: string;
let env: Record<string, string>;
let cfg: MemoryConfig;
let state: MemoryState;
const T0 = new Date("2026-01-01T00:00:00Z");
const later = (min: number) => new Date(T0.getTime() + min * 60_000);

const folder = (name: string) => join(dir, "pi/memory", name);
function makeFolder(name: string, cwd?: string) {
  mkdirSync(folder(name), { recursive: true });
  if (cwd) {
    mkdirSync(join(dir, "pi/sessions", name), { recursive: true });
    writeFileSync(join(dir, "pi/sessions", name, "s.jsonl"), JSON.stringify({ cwd }) + "\n");
  }
}
const project = (name: string) => {
  const p = join(home, name);
  mkdirSync(p, { recursive: true });
  return p;
};

beforeEach(() => {
  identity.fn = null;
  resetProjectCache();
  dir = tempDir();
  home = join(dir, "home");
  mkdirSync(join(home), { recursive: true });
  mkdirSync(join(dir, "pi/memory"), { recursive: true });
  env = { HOME: home, USERPROFILE: home };
  cfg = { ...parseMemoryConfig(PI_TOML(dir)), excludePaths: [`${home}/scratch/**`] };
  state = loadMemoryState(join(dir, "memory.json"));
});

describe("discover", () => {
  it("a folder that appears between two scans is mapped on the second", async () => {
    expect((await discover(cfg, state, env, T0)).stores.pi).toEqual([]);
    makeFolder("--a--", project("a"));
    const r = await discover(cfg, state, env, later(1));
    expect(r.stores.pi).toMatchObject([{ folder: folder("--a--"), key: "home/a", status: "mapped", project: join(home, "a") }]);
  });

  it("a folder without a session file is pending, then mapped once the file exists, and is reported only after 10 minutes", async () => {
    makeFolder("--b--");
    writeFileSync(join(folder("--b--"), "MEMORY.md"), "x");
    await discover(cfg, state, env, T0);
    expect(Object.values(state.folders)[0]).toMatchObject({ status: "pending", key: null });
    expect(unresolvedNeedsYou(state, later(9))).toEqual([]);
    expect(unresolvedNeedsYou(state, later(10))).toMatchObject([{ reason_code: "memory_folder_unresolved" }]);

    makeFolder("--b--", project("b"));
    await discover(cfg, state, env, later(11));
    expect(Object.values(state.folders)[0]).toMatchObject({ status: "mapped", key: "home/b", firstSeen: T0.toISOString() });
    expect(unresolvedNeedsYou(state, later(30))).toEqual([]);
  });

  it("a pending folder that holds no file is not reported until it holds one", async () => {
    makeFolder("--b--");
    mkdirSync(join(folder("--b--"), "sub"));
    await discover(cfg, state, env, T0);
    expect(unresolvedNeedsYou(state, later(30))).toEqual([]);
    writeFileSync(join(folder("--b--"), "sub", "MEMORY.md"), "x");
    expect(unresolvedNeedsYou(state, later(30))).toMatchObject([{ reason_code: "memory_folder_unresolved", scope: folder("--b--") }]);
  });

  it("a folder no session names maps to the known checkout or worktree whose folder name it is", async () => {
    const main = project("code/app");
    const tree = project("wt/app-1");
    makeFolder(`--${main.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    makeFolder(`--${tree.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    const r = await discover(cfg, state, env, T0, async () => [{ path: main, identity: null, worktrees: [main, tree] }]);
    expect(r.stores.pi!.map((f) => [f.status, f.project]).sort()).toEqual([["mapped", main], ["mapped", tree]]);
  });

  it("a folder whose name two checkouts share stays pending", async () => {
    const dashed = project("x-y");
    const nested = project("x/y");
    makeFolder(`--${dashed.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    const two = async () => [dashed, nested].map((path) => ({ path, identity: null, worktrees: [] }));
    expect((await discover(cfg, state, env, T0, two)).stores.pi).toMatchObject([{ status: "pending", key: null }]);
  });

  it.each([
    ["is not re-resolved within 5 minutes", 4, false, "pending"],
    ["is re-resolved after 5 minutes", 5, false, "mapped"],
    ["is re-resolved at once when the store gains a folder", 1, true, "mapped"],
  ])("a pending folder %s", async (_name, min, addFolder, status) => {
    makeFolder("--b--");
    await discover(cfg, state, env, T0);
    makeFolder("--b--", project("b"));
    if (addFolder) makeFolder("--c--");
    await discover(cfg, state, env, later(min));
    expect(state.folders[`pi:${folder("--b--")}`]).toMatchObject({ status });
  });

  it("an excluded or gone path, or a folder matching [exclude].folders, is never mapped", async () => {
    makeFolder("--ex--", project("scratch/x"));
    makeFolder("--gone--", join(home, "missing"));
    makeFolder("--out--", "/elsewhere/out");
    makeFolder("--skip--", project("skip"));
    cfg = { ...cfg, excludeFolders: [`${dir}/pi/memory/--sk*`] };
    await discover(cfg, state, env, T0);
    const status = (n: string) => state.folders[Object.keys(state.folders).find((k) => k.endsWith(n))!]!;
    expect(status("--ex--")).toMatchObject({ status: "excluded", key: null });
    expect(status("--gone--")).toMatchObject({ status: "gone", key: null });
    expect(status("--out--")).toMatchObject({ status: "excluded", key: null });
    expect(status("--skip--")).toMatchObject({ status: "excluded", key: null });
    expect(status("--skip--").project).toBeUndefined();
  });

  it("a mapped folder whose project is deleted turns gone, and one whose folder is deleted is dropped", async () => {
    makeFolder("--a--", project("a"));
    makeFolder("--c--", project("c"));
    await discover(cfg, state, env, T0);
    rmSync(join(home, "a"), { recursive: true });
    rmSync(folder("--c--"), { recursive: true });
    await discover(cfg, state, env, later(1));
    expect(Object.values(state.folders)).toMatchObject([{ folder: folder("--a--"), status: "gone", key: null }]);
  });

  it("a mapped folder keeps its key when the remote lookup fails on a recheck", async () => {
    makeFolder("--a--", project("a"));
    identity.fn = async () => "github.com/o/a";
    await discover(cfg, state, env, T0);
    identity.fn = () => Promise.reject(new Error("git timed out"));
    await discover(cfg, state, env, later(6));
    expect(state.folders[`pi:${folder("--a--")}`]).toMatchObject({ key: "github.com/o/a", status: "mapped" });
    expect(state.folders[`pi:${folder("--a--")}`]!.rekeyed).toBeUndefined();
  });

  it("a store that matches transcripts to folders lists them once per pass", async () => {
    const pi = cfg.stores.find((x) => x.id === "pi") as FolderStoreSpec;
    const files = "{root}/../sessions/*/*.jsonl";
    cfg = { ...cfg, stores: [{ ...pi, project: { strategy: "jsonl-field", files, field: "cwd", line: "first", match: "folder" } }] };
    for (const n of ["a", "b", "c"]) makeFolder(`--${project(n).slice(1).replace(/[/\\:]/g, "-")}--`, join(home, n));
    globbed.length = 0;
    const r = await discover(cfg, state, env, T0);
    expect(r.stores.pi!.map((f) => f.key).sort()).toEqual(["home/a", "home/b", "home/c"]);
    expect(globbed.filter((p) => p.endsWith("*.jsonl"))).toHaveLength(1);
  });

  it("a store whose root is missing is skipped and the other store still maps", async () => {
    cfg = { ...cfg, stores: [{ ...(cfg.stores[0] as FolderStoreSpec), id: "claude", root: join(dir, "nope"), enabled: true }, ...cfg.stores.filter((s) => s.id === "pi")] };
    makeFolder("--a--", project("a"));
    const r = await discover(cfg, state, env, T0);
    expect(r.skipped).toMatchObject([{ id: "claude" }]);
    expect(r.stores.pi).toHaveLength(1);
  });
});

it("state round-trips through save and load, and a corrupt file loads empty", () => {
  state.manifest["pi/home/a/MEMORY.md"] = "abc";
  state.held.push("pi/home/a");
  expect(saveMemoryState(state)).toBeNull();
  expect(loadMemoryState(state.file)).toMatchObject({ manifest: state.manifest, held: ["pi/home/a"] });
  writeFileSync(state.file, "{nope");
  expect(loadMemoryState(state.file)).toMatchObject({ folders: {}, manifest: {}, held: [] });
});
