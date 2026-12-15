import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import { readCodexRegion } from "../../src/agents/codex.js";
import { checkoutAt, type Device } from "../../src/device.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { repoChoice } from "../../src/policy/resolve.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { applyOverrides, planOverrides } from "../../src/render/overrides.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
let repo: string;
let codexFile: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  codexFile = join(home, ".codex/config.toml");
  lib = join(home, "lib");
  repo = join(home, "code/app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "git@github.com:o/app.git");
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

const skillMd = (n: string) => `---\nname: ${n}\n---\n`;
const library = (names: string[]) => names.forEach((n) => write(join(lib, n, "SKILL.md"), skillMd(n)));
const repoCopy = (folder: string, name = folder, root = ".agents/skills") => write(join(repo, root, folder, "SKILL.md"), skillMd(name));
const commitAll = () => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", "x");
};
const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const everywhere = (items: string[]) => `[skills]\n${items.map((s) => `${s} = {}\n`).join("")}`;
const HERE = `["github.com/o/app"]`;
const CLAUDE_OFF_HERE = `[skills]\nexecuting-plans = { on = [{ agents = { except = ["claude"] } }, { agents = ["claude"], repos = { except = ${HERE} } }] }\n`;

async function run(text: string, at = repo) {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const plan = await planOverrides(policy, device(), await checkoutAt(at), state);
  const result = await applyOverrides(plan.actions, state);
  return { plan, result, state, needsYou: [...plan.needsYou, ...result.needsYou] };
}

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const piFile = (dir = repo) => join(dir, ".pi/settings.json");
const exclude = () => readFileSync(join(repo, ".git/info/exclude"), "utf8");

describe("personal copy wins", () => {
  it("matches by repo folder name, not frontmatter name", async () => {
    library(["pr", "other"]);
    repoCopy("pr", "something-else");
    repoCopy("other-copy", "other");
    commitAll();
    await run(everywhere(["pr", "other"]));
    expect(json(piFile()).skills).toEqual(["!pr"]);
  });

  it("Pi gets a local filter and a git exclude; other keys and entries survive and removal is owned-only", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    write(piFile(), JSON.stringify({ theme: "x", skills: ["!mine", "extra"] }));
    await run(everywhere(["pr"]));
    expect(json(piFile())).toEqual({ theme: "x", skills: ["!mine", "extra", "!pr"] });
    expect(exclude()).toContain("/.pi/settings.json");
    await run("");
    expect(json(piFile())).toEqual({ theme: "x", skills: ["!mine", "extra"] });
    expect(Object.keys(loadState().keys).filter((k) => k.startsWith("override:"))).toEqual([]);
  });

  it("Codex entry points at SKILL.md, not the folder, inside one managed region", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    write(codexFile, `model = "m"`);
    const { state } = await run(everywhere(["pr"]));
    const text = readFileSync(codexFile, "utf8");
    expect(text.startsWith('model = "m"\n')).toBe(true);
    expect(parse(text)).toMatchObject({ skills: { config: [{ path: join(repo, ".agents/skills/pr/SKILL.md"), enabled: false }] } });
    expect(Object.keys(readCodexRegion(text))).toEqual(["skills-config"]);
    expect(Object.keys(state.hashes).some((k) => k.includes("config.toml"))).toBe(true);
  });

  it("a Codex entry disabled by hand outside the region is never owned: present on add, a hand edit on removal", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    const hand = `[[skills.config]]\npath = ${JSON.stringify(join(repo, ".agents/skills/pr/SKILL.md"))}\nenabled = false\n`;
    write(codexFile, hand);
    const codex = (cs: { summary: string }[]) => cs.filter((c) => c.summary.includes(codexFile));
    const added = await run(everywhere(["pr"]));
    expect(codex(added.result.changed)).toEqual([]);
    expect(added.result.unchanged.map((u) => u.reason_code)).toEqual(["hand_override"]);
    const removed = await run("");
    expect(codex(removed.result.changed)).toEqual([]);
    expect(removed.needsYou.map((n) => n.reason_code)).toEqual(["hand_override_left"]);
    expect(readFileSync(codexFile, "utf8")).toBe(hand);
  });

  it("a hand-edited region is reported, not overwritten", async () => {
    library(["pr", "gh"]);
    repoCopy("pr");
    commitAll();
    await run(everywhere(["pr"]));
    const edited = readFileSync(codexFile, "utf8").replace("enabled = false", "enabled = false # mine");
    writeFileSync(codexFile, edited);
    repoCopy("gh");
    const { needsYou } = await run(everywhere(["pr", "gh"]));
    expect(needsYou.map((n) => n.reason_code)).toEqual(["hand_edited"]);
    expect(readFileSync(codexFile, "utf8")).toBe(edited);
  });

  it("edits a tracked .pi/settings.json under skip-worktree when Pi trusts the repo", async () => {
    library(["pr"]);
    write(join(repo, ".agents/skills/pr/SKILL.md"), "---\nname: pr\n---\nteam\n");
    write(piFile(), "{}\n");
    commitAll();
    write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [repo]: true }));
    const { needsYou } = await run(everywhere(["pr"]));
    expect(needsYou).toEqual([]);
    expect(json(piFile()).skills).toEqual(["!pr"]);
    expect(git(repo, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^S /);
    expect(existsSync(codexFile)).toBe(true);
  });

  it("turns off a server the repo's tracked .mcp.json defines through Claude's local settings", async () => {
    library(["pr"]);
    write(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { probe: { command: "node" } } }));
    commitAll();
    const { needsYou } = await run(`[mcp.probe]\ncommand = "node"\nagents = ["pi"]\n`);
    expect(needsYou).toEqual([]);
    expect(json(join(repo, ".claude/settings.local.json")).disabledMcpjsonServers).toEqual(["probe"]);
    expect(exclude()).toContain("/.claude/settings.local.json");
  });

  it("uses the repo's copy where repo_copy reaches: no hide, and no link of yours for Pi", async () => {
    library(["pr"]);
    write(join(repo, ".agents/skills/pr/SKILL.md"), "---\nname: pr\n---\nteam\n");
    commitAll();
    write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [repo]: true }));
    const text = `[skills]\npr = { agents = ["pi"], repo_copy = { agents = ["pi"], repos = ${HERE} } }\n`;
    const { needsYou, plan } = await run(text);
    expect(needsYou).toEqual([]);
    expect(plan.actions.filter((a) => a.kind === "json")).toEqual([]);
    const { policy } = parsePolicy(text, readdirSync(lib));
    const links = await planLinks(policy, device(), await renderScope(device()), loadState());
    expect(links.actions.filter((a) => a.kind === "link" && a.skill === "pr")).toEqual([]);
  });

  it("does not report a tracked repo copy that every reading agent with a lever turns off", async () => {
    library(["pr"]);
    write(join(repo, ".agents/skills/pr/SKILL.md"), "---\nname: pr\n---\nteam\n");
    commitAll();
    const state = loadState();
    state.links[join(repo, ".agents/skills/pr")] = join(lib, "pr");
    const { policy } = parsePolicy(`[skills]\npr = { agents = ["antigravity", "claude"] }\n`, readdirSync(lib));
    await planLinks(policy, device(), await renderScope(device()), state);
    const again = await planLinks(policy, device(), await renderScope(device()), state);
    expect(again.needsYou.filter((n) => n.reason_code === "cannot_enforce")).toEqual([]);
  });

  it("leaves a server the repo's .mcp.json defines on for Claude where repo_copy reaches Claude", async () => {
    library(["pr"]);
    write(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { probe: { command: "node" } } }));
    commitAll();
    const { needsYou } = await run(`[mcp.probe]\ncommand = "node"\nagents = ["pi"]\nrepo_copy = { agents = ["claude"], repos = ${HERE} }\n`);
    expect(needsYou).toEqual([]);
    expect(existsSync(join(repo, ".claude/settings.local.json"))).toBe(false);
  });

  it("keeps a subscribed Claude skill out of skillOverrides when its reach leaves the repo", async () => {
    library(["pr"]);
    write(join(repo, ".claude/skills/pr/SKILL.md"), "---\nname: pr\n---\nteam\n");
    commitAll();
    const text = `[skills]\npr = { agents = ["claude"], repos = { except = ${HERE} }, repo_copy = { agents = ["claude"], repos = ${HERE} } }\n`;
    const { needsYou, plan } = await run(text);
    expect(needsYou.filter((n) => n.reason_code === "cannot_enforce")).toHaveLength(1);
    expect(plan.actions.filter((a) => a.kind === "json" && JSON.stringify(a).includes('"pr"'))).toEqual([]);
  });

  it("leaves the repo's copy on after a revoke that keeps the skill's settings", async () => {
    library(["pr"]);
    write(join(repo, ".claude/skills/pr/SKILL.md"), "---\nname: pr\n---\nteam\n");
    write(join(repo, ".agents/skills/pr/SKILL.md"), "---\nname: pr\n---\nteam\n");
    commitAll();
    write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [repo]: true }));
    const text = `[skills]\npr = { invocation = "manual", agents = [], repo_copy = {} }\n`;
    const { policy, errors } = parsePolicy(text, readdirSync(lib));
    expect(errors).toEqual([]);
    expect(repoChoice(policy, "skill:pr", "claude", "github.com/o/app", true)).toBe("subscribe");
    const { needsYou, plan } = await run(text);
    expect(needsYou).toEqual([]);
    expect(plan.actions.filter((a) => a.kind === "json")).toEqual([]);
  });

  it("does not report a tracked repo copy an agent without a lever is subscribed to", async () => {
    library(["pr"]);
    write(join(repo, ".agents/skills/pr/SKILL.md"), "---\nname: pr\n---\nteam\n");
    commitAll();
    const state = loadState();
    state.links[join(repo, ".agents/skills/pr")] = join(lib, "pr");
    const { policy, errors } = parsePolicy(`[skills]\npr = { agents = ["claude"], repo_copy = { agents = ["antigravity"], repos = ${HERE} } }\n`, readdirSync(lib));
    expect(errors).toEqual([]);
    await planLinks(policy, device(), await renderScope(device()), state);
    const again = await planLinks(policy, device(), await renderScope(device()), state);
    expect(again.needsYou.filter((n) => n.reason_code === "cannot_enforce")).toEqual([]);
  });

  it("hides a tracked Pi repo copy even when it matches the personal one", async () => {
    library(["pr"]);
    repoCopy("pr");
    write(piFile(), "{}\n");
    commitAll();
    write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [repo]: true }));
    const { needsYou, plan } = await run(everywhere(["pr"]));
    expect(needsYou).toEqual([]);
    expect(plan.actions).toContainEqual(expect.objectContaining({ kind: "json", file: piFile(), entries: ["!pr"], overlay: expect.any(Object) }));
    expect(JSON.parse(readFileSync(piFile(), "utf8")).skills).toEqual(["!pr"]);
  });

  it("the shared exclude block keeps link lines and override lines across both writers", async () => {
    library(["pr", "gh"]);
    repoCopy("pr");
    commitAll();
    const text = `[skills]\ngh = { repos = ${HERE} }\npr = {}\n`;
    await run(text);
    const { policy } = parsePolicy(text, readdirSync(lib));
    const state = loadState();
    await applyLinks((await planLinks(policy, device(), await renderScope(device(), repo), state)).actions, state);
    expect(exclude()).toContain("/.pi/settings.json");
    expect(exclude()).toContain("/.agents/skills/gh");
    await run(text);
    expect(exclude()).toContain("/.agents/skills/gh");
  });

  it("hides nothing when the personal copy is not reachable for the agent", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    const repoOnly = `[skills]\npr = { repos = ${HERE} }\n`;
    const { needsYou } = await run(repoOnly);
    expect(needsYou.map((n) => [n.reason_code, n.agent]).sort()).toEqual([["personal_copy_unreachable", "codex"], ["personal_copy_unreachable", "pi"]]);
    expect(existsSync(piFile())).toBe(false);
    expect(existsSync(codexFile)).toBe(false);
  });

  it("a link placed in an agent-specific root makes the copy reachable for that agent only", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    const state = loadState();
    state.links[join(repo, ".pi/skills/pr")] = join(lib, "pr");
    const { policy } = parsePolicy(`[skills]\npr = { repos = ${HERE} }\n`, ["pr"]);
    const plan = await planOverrides(policy, device(), await checkoutAt(repo), state);
    await applyOverrides(plan.actions, state);
    expect(json(piFile()).skills).toEqual(["!pr"]);
    expect(plan.needsYou.map((n) => n.agent)).toEqual(["codex"]);
    expect(existsSync(codexFile)).toBe(false);
  });

  it("edits only the owned key and keeps the rest of the file byte for byte", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    const original = `{\n    "theme":   "x",\n    "nested": { "a": [1,   2] }\n}\n`;
    write(piFile(), original);
    await run(everywhere(["pr"]));
    expect(readFileSync(piFile(), "utf8")).toBe(`{\n    "theme":   "x",\n    "nested": { "a": [1,   2] },\n    "skills": [\n        "!pr"\n    ]\n}\n`);
    await run("");
    expect(readFileSync(piFile(), "utf8")).toBe(`{\n    "theme":   "x",\n    "nested": { "a": [1,   2] }\n}\n`);
  });

  it("writes nothing when a compact file already has the entry", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    write(piFile(), `{"a":1,"skills":["!pr"]}`);
    await run(everywhere(["pr"]));
    expect(readFileSync(piFile(), "utf8")).toBe(`{"a":1,"skills":["!pr"]}`);
    write(piFile(), `{"a":1}`);
    await run(everywhere(["pr"]));
    expect(readFileSync(piFile(), "utf8")).toBe(`{"a":1,"skills":["!pr"]}`);
  });

  it.each([
    ["pi", "skills", (t: string) => t.replace('"!pr"', '"!other"'), "pr", () => everywhere(["pr"])],
    ["claude", "skillOverrides", (t: string) => t.replace('"off"', '"on"'), "executing-plans", () => CLAUDE_OFF_HERE],
  ])("a hand edit of an owned %s entry is reported and left alone", async (agent, _key, tweak, name, policyText) => {
    library([name]);
    if (agent === "pi") repoCopy(name);
    commitAll();
    await run(policyText());
    const file = agent === "pi" ? piFile() : join(repo, ".claude/settings.local.json");
    const edited = tweak(readFileSync(file, "utf8"));
    writeFileSync(file, edited);
    const { needsYou } = await run(policyText());
    expect(needsYou.map((n) => n.reason_code)).toContain("hand_edited");
    expect(readFileSync(file, "utf8")).toBe(edited);
  });

  it("a stray line inside the codex region is reported, not dropped", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    write(codexFile, `# enplace managed region begin\nstray = 1\n# enplace managed region end\n`);
    const { needsYou } = await run(everywhere(["pr"]));
    expect(needsYou.map((n) => n.reason_code)).toEqual(["hand_edited"]);
    expect(readFileSync(codexFile, "utf8")).toContain("stray = 1");
  });

  it("writes nothing for Claude when the personal copy already wins", async () => {
    library(["pr"]);
    repoCopy("pr", "pr", ".claude/skills");
    commitAll();
    await run(everywhere(["pr"]));
    expect(existsSync(join(repo, ".claude/settings.local.json"))).toBe(false);
    expect(existsSync(piFile())).toBe(false);
    expect(existsSync(codexFile)).toBe(false);
  });

  it("writes Pi settings per worktree and Codex paths for each", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    const wt = join(home, "code/app-wt");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    await run(everywhere(["pr"]));
    expect(json(piFile(wt)).skills).toEqual(["!pr"]);
    expect(json(piFile()).skills).toEqual(["!pr"]);
    const paths = (parse(readFileSync(codexFile, "utf8")).skills as { config: { path: string }[] }).config.map((c) => c.path);
    expect(paths.sort()).toEqual([join(wt, ".agents/skills/pr/SKILL.md"), join(repo, ".agents/skills/pr/SKILL.md")].sort());
  });

  it("removing the duplicate removes the override and nothing else", async () => {
    library(["pr"]);
    repoCopy("pr");
    commitAll();
    write(codexFile, `model = "m"\n`);
    await run(everywhere(["pr"]));
    git(repo, "rm", "-rq", ".agents");
    await run(everywhere(["pr"]));
    expect(existsSync(piFile())).toBe(false);
    expect(readFileSync(codexFile, "utf8")).toBe(`model = "m"\n`);
    expect(Object.keys(loadState().keys).filter((k) => k.startsWith("override:"))).toEqual([]);
  });
});

