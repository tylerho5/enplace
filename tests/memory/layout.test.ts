import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_SPEC } from "../../src/memory/claude.js";
import { FILES, PROJECT_INSTRUCTIONS, USER_INSTRUCTIONS } from "../../src/memory/files.js";
import { clonePath, decodeKey, encodeKey, normalizeLayout, splitClonePath } from "../../src/memory/layout.js";
import { loadMemoryState, type MemoryState } from "../../src/memory/state.js";
import { tempDir } from "../helpers/git.js";

let clone: string;
let state: MemoryState;
const STORES = [CLAUDE_SPEC, USER_INSTRUCTIONS, PROJECT_INSTRUCTIONS, FILES];
const put = (rel: string, text: string) => {
  const file = join(clone, ...rel.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const tree = (): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out[relative(clone, full).split("\\").join("/")] = readFileSync(full, "utf8");
    }
  };
  walk(clone);
  return out;
};

beforeEach(() => {
  clone = join(tempDir(), "clone");
  mkdirSync(clone);
  state = loadMemoryState(join(clone, "..", "memory.json"));
});

describe("repo layout", () => {
  it.each(["github.com/o/r", "home/code/x", "claude", "~", "a%2Fb/c"])("a key is one segment that decodes back: %s", (key) => {
    expect(encodeKey(key)).not.toContain("/");
    expect(decodeKey(encodeKey(key))).toBe(key);
    expect(splitClonePath(clonePath("claude", key, "sub/x.md"))).toEqual({ store: "claude", key, rel: "sub/x.md" });
  });

  it("moves every store's files, conflict copies and retired keys from the older layout, and leaves the new layout alone", () => {
    state.folders["claude:/n/a"] = { store: "claude", folder: "/n/a", key: "home/code/app", status: "mapped", firstSeen: "" };
    state.held.push("claude/github.com/o/held");
    put("memory.toml", "toml");
    put("claude/home/code/app/MEMORY.md", "index");
    put("claude/home/code/app/sub/fact.md", "fact");
    put("claude/github.com/o/held/x.md", "held fact");
    put("claude/github.com/o/indexed/MEMORY.md", "other index");
    put("user-instructions/claude/CLAUDE.md", "user");
    put("project-instructions/github.com/o/r/.claude%2FCLAUDE.md", "nested");
    put("project-instructions/github.com/o/r/AGENTS.md", "agents");
    put(".conflicts/project-instructions/github.com/o/r/AGENTS.md.win.20261126T120000Z.md", "copy");
    put(".conflicts/claude/home/code/app/sub/fact.md.win.20261126T120000Z.md", "fact copy");
    put(".retired/claude/home/old.key", "home/code/app\n");
    put("claude/home%2Fcode%2Fnew/x.md", "already new");
    put("files/~/notes/a.md", "home note");

    expect(normalizeLayout(clone, STORES, state)).toBe(9);
    expect(tree()).toEqual({
      "memory.toml": "toml",
      "claude/home%2Fcode%2Fapp/MEMORY.md": "index",
      "claude/home%2Fcode%2Fapp/sub/fact.md": "fact",
      "claude/github.com%2Fo%2Fheld/x.md": "held fact",
      "claude/github.com%2Fo%2Findexed/MEMORY.md": "other index",
      "user-instructions/claude/CLAUDE.md": "user",
      "project-instructions/github.com%2Fo%2Fr/.claude/CLAUDE.md": "nested",
      "project-instructions/github.com%2Fo%2Fr/AGENTS.md": "agents",
      ".conflicts/project-instructions/github.com%2Fo%2Fr/AGENTS.md.win.20261126T120000Z.md": "copy",
      ".conflicts/claude/home%2Fcode%2Fapp/sub/fact.md.win.20261126T120000Z.md": "fact copy",
      ".retired/claude/home%2Fold.key": "home/code/app\n",
      "claude/home%2Fcode%2Fnew/x.md": "already new",
      "files/~/notes/a.md": "home note",
    });
    expect(existsSync(join(clone, "claude", "home"))).toBe(false);
    expect(normalizeLayout(clone, STORES, state)).toBe(0);
  });

  it("finds a memory folder's key by its index even on a device that has never mapped it, for files sorted after the index", () => {
    put("claude/home/p/MEMORY.md", "index");
    put("claude/home/p/sub/b.md", "nested fact");
    expect(normalizeLayout(clone, STORES, state)).toBe(2);
    expect(tree()).toEqual({ "claude/home%2Fp/MEMORY.md": "index", "claude/home%2Fp/sub/b.md": "nested fact" });
  });

  it("leaves the home key's folder and its nested files where they are", () => {
    put("claude/home/MEMORY.md", "index");
    put("claude/home/sub/x.md", "nested");
    put(".conflicts/claude/home/sub/x.md.win.20261126T120000Z.md", "copy");
    state.folders["claude:/n/h"] = { store: "claude", folder: "/n/h", key: "home", status: "mapped", firstSeen: "" };
    expect(normalizeLayout(clone, STORES, state)).toBe(0);
    expect(Object.keys(tree()).sort()).toEqual([".conflicts/claude/home/sub/x.md.win.20261126T120000Z.md", "claude/home/MEMORY.md", "claude/home/sub/x.md"]);
  });

  it("keeps the file already in the new layout when both layouts hold it", () => {
    put("claude/home/code/app/MEMORY.md", "stray old");
    put("claude/home%2Fcode%2Fapp/MEMORY.md", "current");
    expect(normalizeLayout(clone, STORES, state)).toBe(1);
    expect(tree()).toEqual({ "claude/home%2Fcode%2Fapp/MEMORY.md": "current" });
  });
});
