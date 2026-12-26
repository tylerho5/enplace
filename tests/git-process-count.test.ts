import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkoutAt, type Device } from "../src/device.js";
import { clearIndexViews, indexCacheDir, indexView, warmIndexViews } from "../src/gitindex.js";
import { repoIdentity } from "../src/identity.js";
import { parsePolicy } from "../src/policy/parse.js";
import { planLinks } from "../src/render/links.js";
import { planMcp } from "../src/render/mcp.js";
import { planOverrides } from "../src/render/overrides.js";
import { upstreamRef } from "../src/repo.js";
import { planSync } from "../src/status.js";
import { loadState, saveState } from "../src/state.js";
import { git, initRepo, tempDir } from "./helpers/git.js";
import { makeUpstream } from "./helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_TRACE2_EVENT"];
const POLICY = `[skills]\npr = {}\n\n[mcp.ctx]\ncommand = "npx"\nrepos = ["github.com/o/app"]\n`;
let saved: Record<string, string | undefined>;
let home: string;

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "GIT_TRACE2_EVENT"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// The git commands a traced run started, by subcommand.
function started(trace: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!existsSync(trace)) return out;
  for (const line of readFileSync(trace, "utf8").split("\n")) {
    if (!line.includes('"event":"start"')) continue;
    const argv = (JSON.parse(line) as { argv: string[] }).argv.slice(1).filter((a) => !a.startsWith("-"));
    out.set(argv[0] ?? "", (out.get(argv[0] ?? "") ?? 0) + 1);
  }
  return out;
}

describe("git processes per sync", () => {
  it("discovers each checkout once across intake, capture and rendering", async () => {
    const repo = join(home, "code/app");
    git(home, "clone", "-q", makeUpstream({ "README.md": "app" }).bare, repo);
    git(repo, "config", "remote.origin.url", "git@github.com:o/app.git");
    write(join(home, ".config/enplace/device.toml"), 'device = "t"\nrepo = "~/lib"\nsearch_roots = ["~/code"]\n');
    write(join(home, "lib/enplace.toml"), POLICY);
    write(join(home, "lib/pr/SKILL.md"), "pr\n");
    const trace = join(home, "trace.json");
    process.env.GIT_TRACE2_EVENT = trace;
    const plan = await planSync({ getSecret: async () => null }, { scope: "all" });
    expect(plan.status).toBe("planned");
    expect(plan.effect.some((e) => e.scope === "repo:github.com/o/app")).toBe(true);
    // The worktree list comes from git's files, so the identity read is the one process a checkout costs.
    expect(started(trace).has("worktree")).toBe(false);
    expect(started(trace).get("config")).toBe(1);
  });

  it.each([false, true])("looks up a recorded checkout once, when the sync starts in it: %s", async (withCwd) => {
    const repo = join(home, "code/app");
    git(home, "clone", "-q", makeUpstream({ "README.md": "app" }).bare, repo);
    git(repo, "config", "remote.origin.url", "git@github.com:o/app.git");
    write(join(home, ".config/enplace/device.toml"), 'device = "t"\nrepo = "~/lib"\nsearch_roots = []\n');
    write(join(home, "lib/enplace.toml"), POLICY);
    write(join(home, "lib/pr/SKILL.md"), "pr\n");
    const cwd = realpathSync(repo);
    const state = loadState();
    state.keys["seen:github.com/o/app"] = JSON.stringify({ path: cwd });
    saveState(state);
    const trace = join(home, "trace.json");
    process.env.GIT_TRACE2_EVENT = trace;
    const plan = await planSync({ getSecret: async () => null, cwd }, { scope: "all", withCwd });
    expect(plan.effect.some((e) => e.scope === "repo:github.com/o/app")).toBe(true);
    expect(started(trace).has("worktree")).toBe(false);
    expect(started(trace).get("config")).toBe(1);
  });

  it("reuses unchanged indexes between runs and reads a changed worktree from Git", async () => {
    const repo = join(home, "app");
    const wt = join(home, "side");
    git(home, "clone", "-q", makeUpstream({ "a.txt": "a" }).bare, repo);
    git(repo, "worktree", "add", "-q", "-b", "side", wt);
    await warmIndexViews([repo, wt]);
    expect(existsSync(indexCacheDir())).toBe(false);
    clearIndexViews();
    await warmIndexViews([repo, wt], { save: true });
    clearIndexViews();
    git(wt, "update-index", "--skip-worktree", "a.txt");
    const trace = join(home, "trace.json");
    process.env.GIT_TRACE2_EVENT = trace;
    expect((await indexView(repo))?.view.entries.get("a.txt")?.tag).toBe("H");
    expect((await indexView(wt))?.view.entries.get("a.txt")?.tag).toBe("S");
    expect(started(trace).get("ls-files")).toBe(1);
  });

  it("falls back to Git when a saved listing is truncated", async () => {
    const repo = join(home, "app");
    git(home, "clone", "-q", makeUpstream({ "a.txt": "a" }).bare, repo);
    await warmIndexViews([repo], { save: true });
    clearIndexViews();
    const dir = indexCacheDir();
    const file = join(dir, readdirSync(dir)[0]!);
    writeFileSync(file, readFileSync(file).subarray(0, -1));
    expect((await indexView(repo))?.view.entries.has("a.txt")).toBe(true);
  });

  it("asks each worktree's index once, however many files planning checks", async () => {
    const lib = join(home, "lib");
    write(join(lib, "pr/SKILL.md"), "---\nname: pr\n---\nmine\n");
    const up = makeUpstream({
      ".agents/skills/pr/SKILL.md": "---\nname: pr\n---\nteam\n",
      ".pi/settings.json": "{}\n",
      ".mcp.json": `{ "mcpServers": { "team": { "command": "t" } } }\n`,
      ".claude/settings.json": "{}\n",
      ".codex/config.toml": "",
    });
    const repo = join(home, "code/app");
    git(home, "clone", "-q", up.bare, repo);
    git(repo, "config", "remote.origin.url", "git@github.com:o/app.git");
    for (const n of [1, 2, 3]) git(repo, "worktree", "add", "-q", "-b", `wt${n}`, join(home, "code", `app-wt${n}`));
    const device: Device = { device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" };
    const { policy, errors } = parsePolicy(POLICY, readdirSync(lib));
    expect(errors).toEqual([]);
    const co = await checkoutAt(repo);
    expect(co.worktrees).toHaveLength(4);

    const trace = join(tempDir(), "trace.json");
    process.env.GIT_TRACE2_EVENT = trace;
    const state = loadState();
    await planLinks(policy, device, { scope: "all", checkouts: [co] }, state);
    await planOverrides(policy, device, co, state);
    await planMcp(policy, device, { scope: "all", checkouts: [co] }, state);
    delete process.env.GIT_TRACE2_EVENT;

    const counts = started(trace);
    console.log(`git processes: ${JSON.stringify(Object.fromEntries(counts))}`);
    expect(counts.get("ls-files") ?? 0).toBeLessThanOrEqual(co.worktrees.length);
    expect(counts.get("show") ?? 0).toBe(0);
  });

  it("starts no process for a repeated read of an unchanged repo", async () => {
    const repo = initRepo({ origin: "git@github.com:o/app.git" });
    await upstreamRef(repo);
    await repoIdentity(repo);

    const trace = join(tempDir(), "trace.json");
    process.env.GIT_TRACE2_EVENT = trace;
    await upstreamRef(repo);
    await repoIdentity(repo);
    delete process.env.GIT_TRACE2_EVENT;

    expect([...started(trace).keys()]).toEqual([]);
  });
});
