import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeExclude, worktreeLookup } from "../../src/render/links.js";
import type { State } from "../../src/state.js";
import { tempDir } from "../helpers/git.js";

const stateWith = (links: string[], excludes: string[] = []): State => ({
  file: "",
  links: Object.fromEntries(links.map((p) => [p, "target"])),
  keys: Object.fromEntries(excludes.map((p) => [`exclude:${p}`, "1"])),
  hashes: {},
});

const block = (file: string) => {
  const text = readFileSync(file, "utf8");
  return text.slice(text.indexOf("managed begin"), text.indexOf("# enplace managed end")).split(/\r?\n/).slice(1).filter(Boolean);
};

describe("writeExclude", () => {
  it("writes each owned path relative to the deepest worktree holding it", async () => {
    const root = tempDir();
    const nested = join(root, ".claude", "worktrees", "w1");
    const file = join(root, ".git", "info", "exclude");
    const state = stateWith(
      [join(root, ".claude", "skills", "x"), join(nested, ".claude", "skills", "y"), join(tempDir(), "elsewhere"), nested],
      [join(root, ".mcp.json")],
    );

    await writeExclude({ kind: "exclude", file, worktrees: [root, nested], paths: [] }, state);

    expect(block(file)).toEqual(["/.claude/skills/x", "/.claude/skills/y", "/.claude/worktrees/w1", "/.mcp.json"]);
  });

  it("places thousands of owned paths across hundreds of worktrees within a second", async () => {
    const root = tempDir();
    const worktrees = [root, ...Array.from({ length: 600 }, (_, i) => join(root, ".claude", "worktrees", `w${i}`))];
    const links = worktrees.flatMap((w, n) => Array.from({ length: 10 }, (_, i) => join(w, ".claude", "skills", `s${n}-${i}`)));
    const file = join(root, ".git", "info", "exclude");

    const started = performance.now();
    await writeExclude({ kind: "exclude", file, worktrees, paths: [] }, stateWith(links));

    expect(performance.now() - started).toBeLessThan(1_000);
    expect(block(file)).toHaveLength(601 * 10);
  });
});

describe("worktreeLookup", () => {
  it("matches a worktree regardless of case on Windows", () => {
    const worktreeOf = worktreeLookup(["C:\\Code\\Repo"]);
    expect(worktreeOf("c:\\code\\repo\\.mcp.json")).toBe(process.platform === "win32" ? "C:\\Code\\Repo" : undefined);
  });
});
