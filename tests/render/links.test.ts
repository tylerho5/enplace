import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rename, symlink, unlink } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import type { Device } from "../../src/device.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { builtinAgents } from "../../src/agents/registry.js";
import { applyLinks, createDirLink, planLinks } from "../../src/render/links.js";
import { renderSkillManifests } from "../../src/render/skill-manifest.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
  // Pi loads project resources only in trusted folders; the fixtures live under a trusted home.
  write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [home]: true }));
  lib = join(home, "lib");
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function library(names: string[]) {
  for (const n of names) write(join(lib, n, "SKILL.md"), `---\nname: ${n}\n---\n`);
}

function checkout(rel: string, origin: string): string {
  const dir = join(home, rel);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", origin);
  return dir;
}

const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });

function policyOf(text: string) {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  return policy;
}

async function sync(text: string, scope: string = "all") {
  const state = loadState();
  const plan = await planLinks(policyOf(text), device(), await renderScope(device(), scope), state);
  const result = await applyLinks(plan.actions, state);
  return { plan, result, needsYou: [...plan.needsYou, ...result.needsYou], unchanged: [...plan.unchanged, ...result.unchanged] };
}

function symlinksUnder(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === ".git" || name === ".home-isolated" || p === lib) continue;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) out[p.slice(home.length + 1)] = readlinkSync(p);
    else if (st.isDirectory()) symlinksUnder(p, out);
  }
  return out;
}

const everywhere = (skills: string[]) => (skills.length ? `[skills]\n${skills.map((s) => `${s} = {}\n`).join("")}` : "");
const inAlpha = (skill: string, agents = "") => `[skills]\n${skill} = { ${agents}repos = ["github.com/o/alpha"] }\n`;

describe("skill links", () => {
  it("one link per folder family; .claude/skills and .agents/skills both", async () => {
    library(["pr"]);
    const { result } = await sync(everywhere(["pr"]));
    expect(symlinksUnder(home)).toEqual({
      ".claude/skills/pr": join(lib, "pr"),
      ".agents/skills/pr": join(lib, "pr"),
      ".config/enplace/antigravity/skills/pr": join(lib, "pr"),
    });
    expect(result.changed.map((c) => [c.operation, c.item])).toEqual([["link", "skill:pr"], ["link", "skill:pr"], ["link", "skill:pr"]]);
  });

  it("releases an owned link that the repo starts tracking instead of deleting it", async () => {
    library(["pr"]);
    const repo = checkout("code/alpha", "git@github.com:o/alpha.git");
    const text = inAlpha("pr");
    await sync(text);
    const link = join(repo, ".agents/skills/pr");
    const claudeLink = join(repo, ".claude/skills/pr");
    expect(readlinkSync(link)).toBe(join(lib, "pr"));
    git(repo, "add", "-f", ".agents/skills/pr", ".claude/skills/pr");
    git(repo, "commit", "-q", "-m", "track the skill links");

    const state = loadState();
    const plan = await planLinks(policyOf(""), device(), await renderScope(device()), state);
    expect(plan.release.sort()).toEqual([link, claudeLink].sort());
    expect(plan.unchanged.map((u) => u.reason_code)).toEqual(["tracked_path", "tracked_path"]);
    const result = await applyLinks(plan.actions, state);
    expect(result.changed).toEqual([]);
    expect(existsSync(link)).toBe(true);
    expect(readlinkSync(link)).toBe(join(lib, "pr"));
    expect(state.links[link]).toBeUndefined();
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("does not recreate a deleted path after git takes ownership", async () => {
    library(["pr"]);
    const repo = checkout("code/alpha", "git@github.com:o/alpha.git");
    const text = inAlpha("pr");
    const link = join(repo, ".agents/skills/pr");
    await sync(text);
    git(repo, "add", "-f", ".agents/skills/pr");
    git(repo, "commit", "-q", "-m", "track link");
    await sync(text);
    rmSync(link);
    await sync(text);
    expect(existsSync(link)).toBe(false);
  });

  it("removes a shared checkout link on partial sync when a reader is denied", async () => {
    library(["pr"]);
    const repo = checkout("code/alpha", "git@github.com:o/alpha.git");
    const text = inAlpha("pr");
    const link = join(repo, ".agents/skills/pr");
    await sync(text);
    expect(existsSync(link)).toBe(true);
    const { needsYou } = await sync(inAlpha("pr", `agents = { except = ["pi"] }, `), repo);
    expect(existsSync(link)).toBe(false);
    expect(needsYou.some((n) => n.reason_code === "no_agent_root")).toBe(true);
  });

  it("writes once when .claude/skills → ../.agents/skills", async () => {
    library(["a"]);
    const repo = checkout("code/alpha", "git@github.com:o/alpha.git");
    mkdirSync(join(repo, ".agents/skills"), { recursive: true });
    mkdirSync(join(repo, ".claude"));
    symlinkSync("../.agents/skills", join(repo, ".claude/skills"));
    const { plan, result } = await sync(inAlpha("a"));
    expect(result.changed).toHaveLength(1);
    expect(plan.actions.filter((a) => a.kind === "link").map((a) => a.agents)).toEqual([["antigravity", "claude", "codex", "pi"]]);
    expect(readlinkSync(join(repo, ".agents/skills/a"))).toBe(join(lib, "a"));
    expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).toContain("/.agents/skills/a\n");
  });

  it.each([
    ["a real folder", (p: string) => write(join(p, "SKILL.md"), "mine"), "collision"],
    ["a hand-made link elsewhere", (p: string) => symlinkSync(join(home, "elsewhere"), p), "collision"],
    ["a link into the library the tool didn't create", (p: string) => symlinkSync(join(lib, "pr"), p), "unowned_link"],
  ])("never replaces %s; reports it", async (_label, make, code) => {
    library(["pr"]);
    const path = join(home, ".claude/skills/pr");
    mkdirSync(dirname(path), { recursive: true });
    make(path);
    const before = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(join(path, "SKILL.md"), "utf8");
    const { result, needsYou, unchanged } = await sync(everywhere(["pr"]));
    const after = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(join(path, "SKILL.md"), "utf8");
    expect(after).toBe(before);
    expect(result.changed.map((c) => c.summary)).toEqual([expect.stringContaining(".agents"), expect.stringContaining(".config/enplace/antigravity")]);
    const reported = [...needsYou.map((n) => n.reason_code), ...unchanged.map((u) => u.reason_code)];
    expect(reported).toEqual([code]);
  });

  it("never removes a link it does not own", async () => {
    library(["pr", "old"]);
    const hand = join(home, ".agents/skills/old");
    mkdirSync(dirname(hand), { recursive: true });
    symlinkSync(join(lib, "old"), hand);
    const { result } = await sync(everywhere(["pr"]));
    expect(readlinkSync(hand)).toBe(join(lib, "old"));
    expect(result.changed.filter((c) => c.operation === "unlink")).toEqual([]);
  });

  it("removes an owned link only if its target is unchanged", async () => {
    library(["pr", "hu"]);
    await sync(everywhere(["pr", "hu"]));
    const moved = join(home, ".claude/skills/hu");
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere);
    rmSync(moved);
    symlinkSync(elsewhere, moved);
    const { result } = await sync(everywhere([]));
    expect(symlinksUnder(home)).toEqual({ ".claude/skills/hu": elsewhere });
    expect(result.changed.map((c) => c.operation)).toEqual(["unlink", "unlink", "unlink", "unlink", "unlink"]);
    expect(loadState().links).toEqual({});
  });

  it("raises no skill_missing for a skill only repos ship", async () => {
    library(["pr"]);
    checkout("code/alpha", "git@github.com:o/alpha.git");
    const text = `[skills]\nexecuting-plans = { agents = { except = ["codex"] } }\n`;
    const { policy, errors } = parsePolicy(text, readdirSync(lib), {}, undefined, ["executing-plans"]);
    expect(errors).toEqual([]);
    const plan = await planLinks(policy, device(), await renderScope(device()), loadState());
    expect(plan.needsYou.map((n) => n.reason_code)).not.toContain("skill_missing");
  });

  it("never links a git-tracked path", async () => {
    library(["a"]);
    const repo = checkout("code/alpha", "git@github.com:o/alpha.git");
    write(join(repo, ".agents/skills/a/SKILL.md"), "team copy");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "team");
    const { unchanged } = await sync(inAlpha("a"));
    expect(readFileSync(join(repo, ".agents/skills/a/SKILL.md"), "utf8")).toBe("team copy");
    expect(lstatSync(join(repo, ".claude/skills/a")).isSymbolicLink()).toBe(true);
    expect(unchanged.map((u) => u.reason_code)).toEqual(["tracked_path"]);
  });

  it("a failing link mid-run keeps earlier links owned and excluded", async () => {
    library(["a"]);
    const repo = checkout("code/alpha", "git@github.com:o/alpha.git");
    mkdirSync(join(repo, ".claude"));
    symlinkSync("../missing", join(repo, ".claude/skills"));
    const { result, needsYou } = await sync(inAlpha("a"));
    const made = join(repo, ".agents/skills/a");
    expect(result.changed).toHaveLength(1);
    expect(needsYou.map((n) => n.reason_code)).toEqual(["link_failed"]);
    expect(loadState().links).toEqual({ [made]: join(lib, "a") });
    expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).toContain("/.agents/skills/a\n");
    expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).not.toContain("/.claude/skills/a");
  });

  it("a failing tracked check holds the checkout's links instead of writing or removing them", async () => {
    library(["a"]);
    const repo = checkout("code/alpha", "git@github.com:o/alpha.git");
    const text = inAlpha("a");
    await sync(text);
    rmSync(join(repo, ".agents/skills/a"));
    writeFileSync(join(repo, ".git/index"), "not an index");
    const { result, needsYou } = await sync(text);
    expect(result.changed).toEqual([]);
    expect(existsSync(join(repo, ".agents/skills/a"))).toBe(false);
    expect(lstatSync(join(repo, ".claude/skills/a")).isSymbolicLink()).toBe(true);
    expect(needsYou.map((n) => n.reason_code)).toEqual(["tracked_check_failed"]);
  });

  it("generic agent needs no code: an [agents.opencode] entry receives .agents/skills links", async () => {
    library(["pr"]);
    const { plan } = await sync(`[agents.opencode]\nextends = "generic"\n` + everywhere(["pr"]));
    const shared = plan.actions.find((a) => a.kind === "link" && a.path === join(home, ".agents/skills/pr"));
    expect(shared?.kind === "link" && shared.agents).toEqual(["codex", "opencode", "pi"]);
  });

  it.each([
    ["no marker", "", null, ["claude", "codex", "pi"]],
    ["only the frontmatter marker", "disable-model-invocation: true\n", null, ["codex"]],
    ["both markers", "disable-model-invocation: true\n", "interface:\n  x: 1\npolicy:\n  allow_implicit_invocation: false\n", []],
  ])("invocation=\"manual\" with %s → needsYou per agent lacking it, master not edited", async (_l, front, yaml, agents) => {
    const master = `---\nname: m\n${front}---\nbody\n`;
    write(join(lib, "m", "SKILL.md"), master);
    if (yaml) write(join(lib, "m", "agents/openai.yaml"), yaml);
    const { needsYou } = await sync(`[skills]\nm = { invocation = "manual" }\n`);
    expect(needsYou.filter((n) => n.reason_code === "manual_marker_missing").map((n) => n.agent).sort()).toEqual(agents);
    expect(readFileSync(join(lib, "m", "SKILL.md"), "utf8")).toBe(master);
  });

  it("a temp machine with two repos and three agents gets exactly the resolver's links; a second run changes nothing", async () => {
    library(["pr", "a", "b", "c", "p"]);
    const alpha = checkout("code/alpha", "git@github.com:o/alpha.git");
    const side = join(home, "wt/alpha-side");
    git(alpha, "worktree", "add", "-q", "-b", "side", side);
    const beta = checkout("code/nested/beta", "https://github.com/O/beta");
    checkout("code/node_modules/gamma", "git@github.com:o/alpha.git");
    const text = `[skills]
pr = {}
a  = { repos = ["github.com/o/alpha"] }
p  = { agents = ["pi"] }
b  = { agents = ["claude", "pi"], repos = ["github.com/o/beta"] }
c  = { agents = ["codex"], repos = ["github.com/o/beta"] }
`;
    const first = await sync(text);
    const L = (n: string) => join(lib, n);
    expect(symlinksUnder(home)).toEqual({
      ".claude/skills/pr": L("pr"),
      ".agents/skills/pr": L("pr"),
      ".config/enplace/antigravity/skills/pr": L("pr"),
      ".pi/agent/skills/p": L("p"),
      "code/alpha/.claude/skills/a": L("a"),
      "code/alpha/.agents/skills/a": L("a"),
      "wt/alpha-side/.claude/skills/a": L("a"),
      "wt/alpha-side/.agents/skills/a": L("a"),
      "code/nested/beta/.claude/skills/b": L("b"),
      "code/nested/beta/.pi/skills/b": L("b"),
    });
    expect(first.needsYou.map((n) => [n.reason_code, n.agent])).toEqual([["no_agent_root", "codex"]]);
    expect(readFileSync(join(beta, ".git/info/exclude"), "utf8")).toMatch(/\/\.claude\/skills\/b\n\/\.pi\/skills\/b\n/);
    expect(git(alpha, "status", "--porcelain")).toBe("");
    expect(git(side, "status", "--porcelain")).toBe("");

    const second = await sync(text);
    expect(second.result.changed).toEqual([]);
    expect(existsSync(join(home, ".config/enplace/owned.json"))).toBe(true);
  });
});

describe("a skill an enabled plugin delivers", () => {
  const plugin = (agent: string, id: string, skills: string[], extra = "") =>
    `[[plugins]]\nagent = "${agent}"\nid = "${id}"\nname = "${id.split("@")[0]}"\nmarketplace = "${id.split("@")[1]}"\n` +
    `enabled = true\nskills = ${JSON.stringify(skills)}\nmcp = []\n${extra || 'scope = "user"\nprojects = []\n'}`;
  const inventory = (...plugins: string[]) => write(join(lib, "devices/t.toml"), plugins.join("\n"));

  it("is not linked for that agent, and the plugin is named with the deny that would bring the link back", async () => {
    library(["brainstorming"]);
    inventory(plugin("codex", "sp@mk", ["brainstorming"]));
    const { unchanged } = await sync(everywhere(["brainstorming"]));
    expect(symlinksUnder(home)).toEqual({
      ".claude/skills/brainstorming": join(lib, "brainstorming"),
      ".pi/agent/skills/brainstorming": join(lib, "brainstorming"),
      ".config/enplace/antigravity/skills/brainstorming": join(lib, "brainstorming"),
    });
    const notes = unchanged.filter((u) => u.reason_code === "duplicate_skipped");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.reason).toContain("plugin:sp");
    expect(notes[0]!.reason).toContain("deny plugin:sp --agent codex");
  });

  it("is linked again in the checkouts of a repo that denies the plugin", async () => {
    library(["brainstorming"]);
    inventory(plugin("codex", "sp@mk", ["brainstorming"]));
    const x = checkout("code/x", "git@github.com:o/x.git");
    const y = checkout("code/y", "git@github.com:o/y.git");
    write(join(home, ".codex/config.toml"), `[projects.${JSON.stringify(x)}]\ntrust_level = "trusted"\n`);
    await sync(everywhere(["brainstorming"]) + `[plugins]\nsp = { repos = { except = ["github.com/o/x"] } }\n`);
    expect(readlinkSync(join(x, ".agents/skills/brainstorming"))).toBe(join(lib, "brainstorming"));
    expect(existsSync(join(y, ".agents/skills/brainstorming"))).toBe(false);
    expect(existsSync(join(home, ".agents/skills/brainstorming"))).toBe(false);
  });

  it("from a project-scope install and a user-scope native source is reported for each repo it is installed for", async () => {
    library(["brainstorming"]);
    const x = checkout("code/x", "git@github.com:o/x.git");
    const z = checkout("code/z", "git@github.com:o/z.git");
    inventory(
      plugin("claude", "superpowers@claude-plugins-official", ["brainstorming"], `scope = "project"\nprojects = [${JSON.stringify(x)}, ${JSON.stringify(z)}]\n`).replace("enabled = true", "enabled = false"),
      plugin("claude", "superpowers@enplace-superpowers", ["brainstorming"]),
      plugin("codex", "sp@mk", ["brainstorming"], `scope = "project"\nprojects = [${JSON.stringify(x)}, ${JSON.stringify(z)}]\n`),
    );
    const { needsYou, unchanged } = await sync(everywhere(["brainstorming"]));
    const dups = needsYou.filter((n) => n.reason_code === "duplicate_plugins");
    expect(dups.map((n) => [n.agent, n.scope])).toEqual([["claude", "repo:github.com/o/x"], ["claude", "repo:github.com/o/z"]]);
    expect(dups.map((n) => n.action)).toEqual([
      expect.stringContaining("deny plugin:superpowers --agent claude --repo github.com/o/x"),
      expect.stringContaining("deny plugin:superpowers --agent claude --repo github.com/o/z"),
    ]);
    const skipped = unchanged.filter((u) => u.reason_code === "duplicate_skipped" && u.reason.includes("plugin:sp")).map((u) => u.reason);
    expect(skipped).toEqual([expect.stringContaining("--repo github.com/o/x"), expect.stringContaining("--repo github.com/o/z")]);
  });
});

describe("createDirLink", () => {
  it.each([
    ["win32", ["dir"], "junction", ["dir", "junction"]],
    ["win32", ["dir", "junction"], "failed", ["dir", "junction"]],
    ["darwin", ["dir"], "failed", ["dir"]],
  ])("on %s with %j failing → %s, old link kept on failure", async (platform, failing, kind, calls) => {
    const base = join(tempDir(), "Tyler Ho");
    const [oldT, newT, link] = [join(base, "old"), join(base, "new"), join(base, "skills", "x")];
    for (const d of [oldT, newT, dirname(link)]) mkdirSync(d, { recursive: true });
    symlinkSync(oldT, link);
    const seen: string[] = [];
    const creator = async (target: string, path: string, type: "dir" | "junction") => {
      seen.push(type);
      if (failing.includes(type)) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      await symlink(target, path);
    };
    expect(await createDirLink(newT, link, { platform: platform as NodeJS.Platform, creator })).toEqual({ kind, leftovers: [] });
    expect(seen).toEqual(calls);
    expect(readlinkSync(link)).toBe(kind === "failed" ? oldT : newT);
    expect(readdirSync(dirname(link))).toEqual(["x"]);
  });

  it.each([
    ["first rename fails → move aside → success", [1], [], "symlink", "new", ["x"]],
    ["second rename fails → old link restored", [1, 3], [], "failed", "old", ["x"]],
    ["removing the moved-aside link fails → reported", [1], ["old"], "symlink", "new", ["bak", "x"]],
  ])("replace on Windows: %s", async (_l, failingRenames, failingUnlinks, kind, now, listing) => {
    const base = join(tempDir(), "Tyler Ho");
    const [oldT, newT, link] = [join(base, "old"), join(base, "new"), join(base, "skills", "x")];
    for (const d of [oldT, newT, dirname(link)]) mkdirSync(d, { recursive: true });
    symlinkSync(oldT, link);
    let n = 0;
    const fakeRename = async (from: string, to: string) => {
      if ((failingRenames as number[]).includes(++n)) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      await rename(from, to);
    };
    const fakeUnlink = async (p: string) => {
      if ((failingUnlinks as string[]).length && p.endsWith(".old")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      await unlink(p);
    };
    const out = await createDirLink(newT, link, { platform: "win32", rename: fakeRename, unlink: fakeUnlink });
    expect(out.kind).toBe(kind);
    expect(readlinkSync(link)).toBe(now === "new" ? newT : oldT);
    const names = readdirSync(dirname(link)).map((f) => (f.endsWith(".old") ? "bak" : f)).sort();
    expect(names).toEqual(listing);
    expect(out.leftovers.map((p) => (p.endsWith(".old") ? "bak" : p))).toEqual(listing.filter((f) => f === "bak"));
  });

  it("never moves a real folder aside", async () => {
    const base = tempDir();
    const [newT, link] = [join(base, "new"), join(base, "x")];
    mkdirSync(newT);
    write(join(link, "SKILL.md"), "mine");
    const out = await createDirLink(newT, link, { platform: "win32", rename: async () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } });
    expect(out.kind).toBe("failed");
    expect(readFileSync(join(link, "SKILL.md"), "utf8")).toBe("mine");
    expect(readdirSync(base).sort()).toEqual(["new", "x"]);
  });
});

// Antigravity's file tools refuse paths under ~/.gemini/config, so its skills live outside it and skills.json names the folder.
describe("antigravity skill folder", () => {
  const manifest = () => join(home, ".gemini/config/skills.json");
  const render = async (text: string) => {
    await sync(text);
    return renderSkillManifests(builtinAgents(process.env), ["antigravity", "claude", "codex", "pi"], loadState());
  };

  it("is listed in skills.json while it holds a link, beside the user's own entries", async () => {
    library(["pr"]);
    write(manifest(), `{\n  "entries": [{ "path": "~/team-skills" }],\n  "exclude": ["old"]\n}\n`);
    await render(everywhere(["pr"]));
    expect(readlinkSync(join(home, ".config/enplace/antigravity/skills/pr"))).toBe(join(lib, "pr"));
    expect(JSON.parse(readFileSync(manifest(), "utf8"))).toEqual({
      entries: [{ path: "~/team-skills" }, { path: join(home, ".config/enplace/antigravity/skills").split(sep).join("/") }], exclude: ["old"],
    });
    expect((await render(everywhere(["pr"]))).changed).toEqual([]);
    await render(everywhere([]));
    expect(JSON.parse(readFileSync(manifest(), "utf8"))).toEqual({ entries: [{ path: "~/team-skills" }], exclude: ["old"] });
  });

  it("rewrites in place an entry an earlier build wrote as ~/, since agy on Windows does not expand it", async () => {
    library(["pr"]);
    write(manifest(), JSON.stringify({ entries: [{ path: "~/.config/enplace/antigravity/skills" }, { path: "~/team-skills" }] }));
    await render(everywhere(["pr"]));
    expect(JSON.parse(readFileSync(manifest(), "utf8")).entries).toEqual([
      { path: join(home, ".config/enplace/antigravity/skills").split(sep).join("/") }, { path: "~/team-skills" },
    ]);
  });

  it("writes no skills.json when nothing is linked there, and removes one only enplace wrote", async () => {
    library(["pr"]);
    await render(everywhere([]));
    expect(existsSync(manifest())).toBe(false);
    await render(everywhere(["pr"]));
    expect(existsSync(manifest())).toBe(true);
    await render(everywhere([]));
    expect(existsSync(manifest())).toBe(false);
  });

  it("takes back a link an earlier build made in ~/.gemini/config/skills", async () => {
    library(["pr"]);
    const old = join(home, ".gemini/config/skills/pr");
    mkdirSync(dirname(old), { recursive: true });
    symlinkSync(join(lib, "pr"), old);
    const state = loadState();
    state.links[old] = join(lib, "pr");
    await applyLinks([], state);
    await sync(everywhere(["pr"]));
    expect(existsSync(old)).toBe(false);
    expect(loadState().links[old]).toBeUndefined();
  });
});
