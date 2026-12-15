import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Checkout } from "../../src/device.js";
import { parseMemoryConfig, type MemoryConfig } from "../../src/memory/config.js";
import { copyIn, copyOut } from "../../src/memory/copy.js";
import { discover } from "../../src/memory/discover.js";
import { FILES, fileHooks, instructionConflicts, placements, PROJECT_INSTRUCTIONS, USER_INSTRUCTIONS } from "../../src/memory/files.js";
import { clonePath } from "../../src/memory/layout.js";
import type { FileStoreSpec } from "../../src/memory/spec.js";
import { loadMemoryState, type MemoryState } from "../../src/memory/state.js";
import { git, tempDir } from "../helpers/git.js";

const NOW = new Date("2026-11-13T12:00:00Z");
const LATER = new Date("2026-11-13T12:06:00Z");
const APP = "github.com/o/app";
const P = PROJECT_INSTRUCTIONS;

let dir: string;
let home: string;
let clone: string;
let env: Record<string, string>;
let cfg: MemoryConfig;
let state: MemoryState;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const cloneOf = (store: string, key: string, rel: string) => join(clone, ...clonePath(store, key, rel).split("/"));
const checkout = (path: string): Checkout => ({ path, identity: null, worktrees: [path] });
const hooks = (spec: FileStoreSpec) => fileHooks(spec, env, () => undefined);
const nowhere = async () => null;

function repo(path: string, remote?: string): string {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "commit", "-q", "--allow-empty", "-m", "init");
  if (remote) git(path, "remote", "add", "origin", remote);
  return path;
}

async function pass(spec: FileStoreSpec, checkouts: string[], now = NOW, locate: (s: string, k: string) => Promise<string | null> = nowhere) {
  await discover({ ...cfg, stores: [spec] }, state, env, now, async () => checkouts.map(checkout));
  const { changed } = await copyIn(clone, [spec], state, now, "dev");
  return copyOut(clone, changed, [spec], state, env, locate, undefined, hooks(spec));
}

beforeEach(() => {
  dir = tempDir();
  home = join(dir, "home");
  clone = join(dir, "clone");
  mkdirSync(home, { recursive: true });
  mkdirSync(clone);
  env = { HOME: home, USERPROFILE: home };
  cfg = { ...parseMemoryConfig('central = "device:dev"\n'), excludePaths: [] };
  state = loadMemoryState(join(dir, "memory.json"));
});

describe("user instructions", () => {
  it.each([
    ["at their default dirs", {}],
    ["at dirs the env moves", { CLAUDE_CONFIG_DIR: "cc", CODEX_HOME: "cx", PI_CODING_AGENT_DIR: "pa" }],
  ])("map under the agent id %s, and an agent with no dir here holds its key", async (_name, moved: Record<string, string>) => {
    Object.assign(env, Object.fromEntries(Object.entries(moved).map(([k, v]) => [k, join(dir, v)])));
    const claudeDir = moved.CLAUDE_CONFIG_DIR ? join(dir, moved.CLAUDE_CONFIG_DIR) : join(home, ".claude");
    const piDir = moved.PI_CODING_AGENT_DIR ? join(dir, moved.PI_CODING_AGENT_DIR) : join(home, ".pi/agent");
    mkdirSync(claudeDir, { recursive: true });
    put(join(piDir, "AGENTS.md"), "pi");
    put(cloneOf("user-instructions", "claude", "CLAUDE.md"), "claude");
    put(cloneOf("user-instructions", "codex", "AGENTS.md"), "codex");

    const r = await discover({ ...cfg, stores: [USER_INSTRUCTIONS] }, state, env, NOW);
    expect(r.stores["user-instructions"]!.map((f) => [f.key, f.folder, f.names])).toEqual([
      ["claude", claudeDir, []],
      ["pi", piDir, ["AGENTS.md"]],
    ]);
    const out = await copyOut(clone, ["user-instructions/claude/CLAUDE.md", "user-instructions/codex/AGENTS.md"], [USER_INSTRUCTIONS], state, env, nowhere, undefined, hooks(USER_INSTRUCTIONS));
    expect(read(join(claudeDir, "CLAUDE.md"))).toBe("claude");
    expect(out.held).toEqual(["user-instructions/codex"]);
  });
});

describe("registered user dir shared with another entry", () => {
  const rules = { "claude-rules": { user: { dir: "~/.claude", files: ["RULES.md"] }, enabled: true } };

  it("keeps the built-in placement, drops the later one, and reports it by id", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    put(join(home, ".claude", "CLAUDE.md"), "claude");
    put(join(home, ".claude", "RULES.md"), "rules");

    expect(placements(USER_INSTRUCTIONS, env, [], rules).map((p) => [p.folder, p.key])).toEqual([[join(home, ".claude"), "claude"]]);
    const [conflict] = instructionConflicts(env, rules);
    expect(conflict).toMatchObject({ id: "instructions.claude-rules" });
    expect(conflict!.error).toContain("already used by claude");
    expect(conflict!.error).toContain("CLAUDE.md");

    const r = await discover({ ...cfg, stores: [USER_INSTRUCTIONS], instructions: rules }, state, env, NOW);
    expect(r.stores["user-instructions"]!.map((f) => [f.key, f.names])).toEqual([["claude", ["CLAUDE.md"]]]);
    expect(r.skipped.map((s) => s.id)).toContain("instructions.claude-rules");
  });

  it("lets the first of two registered entries on one dir keep it", () => {
    const extra = {
      a: { user: { dir: "~", files: ["A.md"] }, enabled: true },
      b: { user: { dir: "~/", files: ["B.md"] }, enabled: true },
    };
    mkdirSync(home, { recursive: true });
    expect(placements(USER_INSTRUCTIONS, env, [], extra).filter((p) => p.folder === join(home)).map((p) => p.key)).toEqual(["a"]);
    expect(instructionConflicts(env, extra).map((c) => c.id)).toEqual(["instructions.b"]);
  });

  it("a built-in whose dir an override moves onto another agent's dir falls back to its own", () => {
    const extra = { claude: { user: { dir: "~/.codex", files: ["CLAUDE.md"] }, enabled: true } };
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    const keys = placements(USER_INSTRUCTIONS, env, [], extra).map((p) => [p.folder, p.key]);
    expect(keys).toEqual(expect.arrayContaining([[join(home, ".claude"), "claude"], [join(home, ".codex"), "codex"]]));
    expect(instructionConflicts(env, extra).map((c) => c.id)).toEqual(["instructions.claude"]);
  });
});

describe("project instructions", () => {
  it("a name git starts tracking keeps its clone copy, and comes back from the clone once a branch drops it", async () => {
    const app = repo(join(dir, "app"), `https://${APP}.git`);
    git(app, "branch", "side");
    put(join(app, "AGENTS.md"), "v1");
    await pass(P, [app]);
    expect(read(cloneOf(P.id, APP, "AGENTS.md"))).toBe("v1");

    git(app, "add", "AGENTS.md");
    git(app, "commit", "-q", "-m", "track");
    await pass(P, [app]);
    expect(read(cloneOf(P.id, APP, "AGENTS.md"))).toBe("v1");
    expect(state.manifest[join(app, "AGENTS.md")]).toBeUndefined();

    git(app, "checkout", "-q", "side");
    expect(existsSync(join(app, "AGENTS.md"))).toBe(false);
    await pass(P, [app]);
    expect(read(join(app, "AGENTS.md"))).toBe("v1");
    expect(read(cloneOf(P.id, APP, "AGENTS.md"))).toBe("v1");
  });

  it("copy out leaves a file alone that git starts tracking after discovery, even when it still matches its base", async () => {
    const app = repo(join(dir, "app"), `https://${APP}.git`);
    put(join(app, "CLAUDE.local.md"), "v1");
    await pass(P, [app]);
    await discover({ ...cfg, stores: [P] }, state, env, NOW, async () => [checkout(app)]);
    git(app, "add", "CLAUDE.local.md");
    put(cloneOf(P.id, APP, "CLAUDE.local.md"), "v2");

    const out = await copyOut(clone, [clonePath(P.id, APP, "CLAUDE.local.md")], [P], state, env, nowhere, undefined, hooks(P));
    expect(out.written).toEqual([]);
    expect(read(join(app, "CLAUDE.local.md"))).toBe("v1");
  });

  it("clone paths keep a nested file and a repo named .claude apart", async () => {
    const [you, dot] = [join(dir, "src/you"), join(dir, "src/dot")];
    put(join(you, ".claude/CLAUDE.md"), "nested");
    put(join(dot, "CLAUDE.md"), "repo");
    const map = (folder: string, key: string, names: string[]) =>
      (state.folders[`${P.id}:${folder}`] = { store: P.id, folder, key, status: "mapped", firstSeen: NOW.toISOString(), project: folder, names });
    map(you, "github.com/you", [".claude/CLAUDE.md"]);
    map(dot, "github.com/you/.claude", ["CLAUDE.md"]);
    const { changed } = await copyIn(clone, [P], state, NOW, "dev");
    expect(changed.sort()).toEqual([clonePath(P.id, "github.com/you", ".claude/CLAUDE.md"), clonePath(P.id, "github.com/you/.claude", "CLAUDE.md")].sort());

    state = loadMemoryState(join(dir, "other.json"));
    const targets: Record<string, string> = { "github.com/you": repo(join(dir, "dst/you")), "github.com/you/.claude": repo(join(dir, "dst/dot")) };
    await copyOut(clone, changed, [P], state, env, async (_s, k) => targets[k] ?? null, undefined, hooks(P));
    expect(read(join(dir, "dst/you/.claude/CLAUDE.md"))).toBe("nested");
    expect(read(join(dir, "dst/dot/CLAUDE.md"))).toBe("repo");
    expect(existsSync(join(dir, "dst/you/CLAUDE.md"))).toBe(false);
  });

  it("a home folder that is a repo leaves user files to the user store, and a rekey keeps other stores' bases", async () => {
    repo(home);
    put(join(home, "AGENTS.md"), "home");
    put(join(home, ".claude/CLAUDE.md"), "user");
    const memoryFact = join(home, ".claude/projects/p/memory/a.md");
    const foreign = { [memoryFact]: "fact-sha", [join(home, ".claude/CLAUDE.md")]: "user-sha" };
    Object.assign(state.manifest, foreign);

    await pass(P, [home]);
    const id = `${P.id}:${home}`;
    expect(state.folders[id]).toMatchObject({ key: "home", names: ["AGENTS.md"] });

    git(home, "remote", "add", "origin", "https://github.com/o/dots.git");
    await discover({ ...cfg, stores: [P] }, state, env, LATER, async () => [checkout(home)]);
    expect(state.folders[id]).toMatchObject({ key: "github.com/o/dots", rekeyed: true });
    expect(state.manifest[join(home, "AGENTS.md")]).toBeUndefined();
    expect(state.manifest).toMatchObject(foreign);
  });

  describe("info/exclude", () => {
    const RENDER_BLOCK = "# enplace managed begin\n/.claude/skills/x\n# enplace managed end\n";
    let app: string;
    beforeEach(() => {
      app = repo(join(dir, "app"), `https://${APP}.git`);
      put(cloneOf(P.id, APP, "CLAUDE.local.md"), "local");
      put(cloneOf(P.id, APP, ".claude/CLAUDE.md"), "nested");
    });
    const created = [clonePath(P.id, APP, ".claude/CLAUDE.md"), clonePath(P.id, APP, "CLAUDE.local.md")];
    const out = () => copyOut(clone, created, [P], state, env, async () => app, undefined, hooks(P));

    it("lists each file copy out creates in its own block once, beside render's block", async () => {
      const exclude = join(app, ".git/info/exclude");
      put(exclude, RENDER_BLOCK);
      await out();
      const want = `${RENDER_BLOCK}# enplace-memory managed begin\n/.claude/CLAUDE.md\n/CLAUDE.local.md\n# enplace-memory managed end\n`;
      expect(read(exclude)).toBe(want);
      expect(git(app, "status", "--porcelain")).toBe("");

      rmSync(join(app, "CLAUDE.local.md"));
      state = loadMemoryState(join(dir, "fresh.json"));
      await out();
      expect(read(join(app, "CLAUDE.local.md"))).toBe("local");
      expect(read(exclude)).toBe(want);
    });

    it("creates no file when the exclude cannot be written", async () => {
      rmSync(join(app, ".git/info/exclude"), { force: true });
      mkdirSync(join(app, ".git/info/exclude"));
      const r = await out();
      expect(r.failed.map((f) => f.file).sort()).toEqual([join(app, ".claude/CLAUDE.md"), join(app, "CLAUDE.local.md")]);
      expect(existsSync(join(app, "CLAUDE.local.md"))).toBe(false);
    });
  });
});

describe("files store checkouts", () => {
  const withPaths = (paths: Record<string, string[]>): FileStoreSpec => ({ ...FILES, placement: { from: "paths", paths } });

  it("an empty paths table places no checkout and asks for none", async () => {
    const app = repo(join(dir, "app"), `https://${APP}.git`);
    let asked = 0;
    const spec = withPaths({});
    await discover({ ...cfg, stores: [spec] }, state, env, NOW, async () => (asked++, [checkout(app)]));
    expect(asked).toBe(0);
    expect(state.folders).toEqual({});
    expect(placements(spec, env, [checkout(app)])).toEqual([]);
  });

  it("a home-only table places no checkout", () => {
    expect(placements(withPaths({ "~": ["notes"] }), env, [checkout(join(dir, "app"))]).map((p) => p.key)).toEqual(["~"]);
  });

  it("listed project keys narrow discovery to the checkouts of those projects", async () => {
    const app = repo(join(dir, "app"), `https://${APP}.git`);
    const other = repo(join(dir, "other"), "https://github.com/o/other.git");
    put(join(app, "notes", "a.md"), "a");
    put(join(other, "notes", "b.md"), "b");
    const spec = withPaths({ [APP]: ["notes"] });
    const byKey = async () => new Map([[APP, { mains: [app] }], ["github.com/o/other", { mains: [other] }]]);
    await discover({ ...cfg, stores: [spec] }, state, env, NOW, async () => [checkout(app), checkout(other)], byKey);
    expect(Object.values(state.folders).map((f) => f.folder)).toEqual([app]);
  });
});
