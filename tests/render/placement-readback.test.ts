import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkoutAt, discoverCheckouts, type Checkout, type Device } from "../../src/device.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective } from "../../src/policy/resolve.js";
import type { Policy } from "../../src/policy/types.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { applyMcp, planMcp } from "../../src/render/mcp.js";
import { applyOverrides, planOverrides, planUserOverrides } from "../../src/render/overrides.js";
import { loadState } from "../../src/state.js";
import { fakeClaude, loads } from "../../verify/delivery/agents.js";
import { reportsOf } from "../../verify/delivery/reported.js";
import { git, tempDir } from "../helpers/git.js";

// The renderer's contract: whatever `explain` resolves visible for an (agent, checkout) is what the agent,
// reading its own native files, actually loads there. Each case renders a policy into a scratch HOME with two
// repositories, reads the native files back and compares. A mismatch is allowed only when the run reported it.

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
let a: string;
let b: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  lib = join(home, "lib");
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/trust.json"), JSON.stringify({ [home]: true }));
  a = checkout("code/a", "git@github.com:o/a.git");
  b = checkout("code/b", "git@github.com:o/b.git");
  for (const name of ["x", "y"]) write(join(lib, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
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

function checkout(rel: string, origin: string): string {
  const dir = join(home, rel);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", origin);
  return dir;
}

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const codexUser = () => join(home, ".codex/config.toml");

// Codex reads its project config only in trusted projects.
function trust(dir: string) {
  const current = existsSync(codexUser()) ? readFileSync(codexUser(), "utf8") : "";
  write(codexUser(), `${current}[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`);
}

// Entries for mcp:ctx and skill:x; each takes reach keys written inline, and "" reaches everywhere.
const entries = (ctx: string, x: string) =>
  `[mcp]\nctx = { command = "npx", args = ["-y", "ctx"]${ctx && `, ${ctx}`} }\n[skills]\nx = {${x && ` ${x} `}}\n`;
const both = (reach: string) => entries(reach, reach);
const OFF = "agents = []";
const IN_A = `repos = ["github.com/o/a"]`;
const NOT_A = `repos = { except = ["github.com/o/a"] }`;
// Every agent everywhere, except these agents in github.com/o/a.
const denyIn = (agents: string[]) => `on = [{ agents = { except = ${JSON.stringify(agents)} } }, { agents = ${JSON.stringify(agents)}, ${NOT_A} }]`;

interface Rendered {
  policy: Policy;
  changed: { operation: string; item: string; summary: string }[];
  needsYou: { reason_code: string; action: string }[];
  untouched: { items: string[]; reason_code: string }[];
  outcomes: { item: string; agent: string; scope: string; before: string; after: string; state: string; file?: string }[];
}

async function render(text: string, scope: string = "all"): Promise<Rendered> {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const out: Rendered = { policy, changed: [], needsYou: [], untouched: [], outcomes: [] };
  const links = await planLinks(policy, device(), scope, state);
  const linkRes = await applyLinks(links.actions, state);
  out.changed.push(...linkRes.changed);
  out.needsYou.push(...links.needsYou, ...linkRes.needsYou);
  out.untouched.push(...links.unchanged, ...linkRes.unchanged);
  out.outcomes.push(...linkRes.outcomes);
  const userRes = await applyOverrides(planUserOverrides(policy, state), state);
  out.changed.push(...userRes.changed);
  out.needsYou.push(...userRes.needsYou);
  out.outcomes.push(...userRes.outcomes);
  const checkouts = scope === "all" ? await discoverCheckouts(device()) : [await checkoutAt(scope)];
  for (const co of checkouts) {
    const ov = await planOverrides(policy, device(), co, state);
    const ovRes = await applyOverrides(ov.actions, state);
    out.changed.push(...ovRes.changed);
    out.needsYou.push(...ov.needsYou, ...ovRes.needsYou);
    out.untouched.push(...ov.unchanged, ...ovRes.unchanged);
    out.outcomes.push(...ovRes.outcomes);
  }
  const mcp = await planMcp(policy, device(), scope, state, { getSecret: async () => null });
  const mcpRes = await applyMcp(mcp.actions, state, { run: fakeClaude(home) });
  out.changed.push(...mcpRes.changed);
  out.needsYou.push(...mcp.needsYou, ...mcpRes.needsYou);
  out.untouched.push(...mcp.unchanged, ...mcpRes.unchanged);
  out.outcomes.push(...mcpRes.outcomes);
  return out;
}

// What the agent loads, read back from its own files (verify/delivery/agents.ts states the model of each agent).
const nativeSkills = (agent: "claude" | "pi" | "codex", wt: string): Set<string> => loads(agent, home, { dir: wt, checkout: wt }).skills;
const nativeMcp = (agent: "claude" | "pi" | "codex", co: Checkout): Set<string> => loads(agent, home, { dir: co.worktrees[0]!, checkout: co.path }).mcp;

// Every (agent, checkout) pair whose native visibility differs from the resolved one.
async function mismatches(policy: Policy, checkouts: Checkout[]) {
  const out: string[] = [];
  for (const co of checkouts) {
    for (const agent of ["claude", "pi", "codex"] as const) {
      const want = effective(policy, agent, co.identity);
      const skills = nativeSkills(agent, co.worktrees[0]!);
      const mcp = nativeMcp(agent, co);
      for (const s of want.skills) if (!skills.has(s)) out.push(`${agent} ${co.identity}: skill:${s} resolved visible, native absent`);
      for (const s of skills) if (!want.skills.includes(s)) out.push(`${agent} ${co.identity}: skill:${s} native visible, resolved absent`);
      for (const m of want.mcp) if (!mcp.has(m)) out.push(`${agent} ${co.identity}: mcp:${m} resolved visible, native absent`);
      for (const m of mcp) if (!want.mcp.includes(m)) out.push(`${agent} ${co.identity}: mcp:${m} native visible, resolved absent`);
    }
  }
  return out;
}

// A mismatch is acceptable only when the run said something about that item (verify/delivery/reported.ts).
function unreported(view: Rendered, found: string[]): string[] {
  const notes = { needsYou: view.needsYou, unchanged: view.untouched };
  return found.filter((line) => {
    const name = /(?:skill|mcp):([^\s:]+)/.exec(line)?.[1];
    return !name || reportsOf(notes, name).length === 0;
  });
}

function snapshot(roots: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    let entries: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) out[p] = `link:${readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p);
      else out[p] = readFileSync(p, "utf8");
    }
  };
  for (const root of roots) walk(root);
  return out;
}

const GIVE = both("");
const DENY_A = both(NOT_A);

describe("resolved visibility matches the native files", () => {
  const scenarios: Record<string, string> = {
    everywhere: GIVE,
    "deny in a checkout": DENY_A,
    "only one checkout": both(IN_A),
    "deny for one agent in a checkout": both(denyIn(["pi"])),
    "deny for one agent everywhere": both(`agents = { except = ["codex"] }`),
    "only one agent": both(`agents = ["pi"]`),
    retired: entries("", `lifecycle = "retired"`),
    manual: entries("", `invocation = "manual"`),
  };
  for (const [name, text] of Object.entries(scenarios)) {
    it(name, async () => {
      trust(a);
      trust(b);
      const view = await render(text);
      expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
      const again = await render(text);
      expect(again.changed).toEqual([]);
      // A missing manual marker and a repo exclusion Claude cannot enforce are standing conditions, reported every run.
      expect(again.needsYou.filter((n) => !["manual_marker_missing", "cannot_enforce"].includes(n.reason_code))).toEqual([]);
    });
  }

  for (const subset of [["claude"], ["pi", "codex"], ["claude", "pi", "codex"]]) {
    it(`deny ${subset.join("+")} in one checkout`, async () => {
      trust(a);
      trust(b);
      const text = both(denyIn(subset));
      const view = await render(text);
      expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
      expect((await render(text)).changed).toEqual([]);
    });
  }

  it("keeps the personal copy when the repo commits its own", async () => {
    trust(a);
    trust(b);
    write(join(b, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    write(join(b, ".claude/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    const view = await render(GIVE);
    expect(view.needsYou).toEqual([]);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("hides a committed repo copy in the checkout that denies it", async () => {
    trust(a);
    trust(b);
    write(join(a, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    write(join(a, ".claude/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    git(a, "add", ".agents/skills/x", ".claude/skills/x");
    git(a, "commit", "-q", "-m", "team skill");
    const view = await render(DENY_A);
    for (const agent of ["claude", "pi", "codex"] as const) expect(nativeSkills(agent, a).has("x")).toBe(false);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("inherits the checkout's placement in a linked worktree", async () => {
    trust(a);
    trust(b);
    git(a, "worktree", "add", "-q", "-b", "wt", join(home, "wt-a"));
    const text = DENY_A;
    const view = await render(text);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("keeps global placement and other checkouts alone during a --here sync", async () => {
    trust(a);
    trust(b);
    await render(GIVE);
    const others = () => snapshot([b]);
    const before = others();
    const deny = DENY_A;
    await render(deny, a);

    // User placement is global and a partial sync never demotes or unlinks it (R51).
    expect(readlinkSync(join(home, ".claude/skills/x"))).toBe(join(lib, "x"));
    expect(others()).toEqual(before);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    expect(nativeMcp("pi", await checkoutAt(b)).has("ctx")).toBe(true);

    // Per-checkout MCP hides and Claude's skill lever are repo-scope writes, so --here enforces those.
    expect(nativeMcp("pi", await checkoutAt(a)).has("ctx")).toBe(false);
    expect(nativeMcp("codex", await checkoutAt(a)).has("ctx")).toBe(false);
    expect(nativeSkills("claude", a).has("x")).toBe(false);
    // Pi and Codex skills have no lever here, so their deny waits for a full sync (R51's recorded cost).
    expect(nativeSkills("pi", a).has("x")).toBe(true);

    const full = await render(deny);
    expect(unreported(full, await mismatches(full.policy, await discoverCheckouts(device())))).toEqual([]);
    expect(nativeSkills("pi", a).has("x")).toBe(false);
    expect(nativeSkills("codex", a).has("x")).toBe(false);
  });

  it("reports an untrusted Pi project instead of claiming a hide", async () => {
    trust(a);
    trust(b);
    write(join(home, ".pi/agent/trust.json"), JSON.stringify({}));
    const { needsYou } = await render(DENY_A);
    expect(needsYou.map((n) => n.reason_code)).toContain("pi_untrusted");
  });

  it("releases a link the repository starts tracking, and says so", async () => {
    trust(a);
    trust(b);
    const onlyA = entries(OFF, IN_A);
    await render(onlyA);
    git(a, "add", "-f", ".agents/skills/x");
    git(a, "commit", "-q", "-m", "track the link");
    const view = await render(entries(OFF, OFF));
    expect(view.untouched.map((u) => u.reason_code)).toContain("tracked_path");
    expect(existsSync(join(a, ".agents/skills/x"))).toBe(true);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("reports a denied repo copy whose filter file is tracked", async () => {
    trust(a);
    trust(b);
    write(join(a, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    write(join(a, ".pi/settings.json"), "{}\n");
    git(a, "add", "-f", ".agents/skills/x/SKILL.md", ".pi/settings.json");
    git(a, "commit", "-q", "-m", "tracked settings");
    const view = await render(entries(OFF, NOT_A));
    expect(view.needsYou.map((n) => n.reason_code)).toContain("no_local_lever");
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("keeps a demoted checkout link when a --here sync runs in that checkout", async () => {
    trust(a);
    trust(b);
    const text = entries(OFF, denyIn(["pi"]));
    await render(text);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    const view = await render(text, b);
    expect(view.changed.filter((c) => c.operation === "unlink")).toEqual([]);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    expect(nativeSkills("codex", b).has("x")).toBe(true);
  });

  it("keeps reporting a released tracked copy its entry excludes", async () => {
    trust(a);
    trust(b);
    const onlyA = entries(OFF, IN_A);
    await render(onlyA);
    git(a, "add", "-f", ".agents/skills/x");
    git(a, "commit", "-q", "-m", "track the link");
    await render(onlyA);
    const view = await render(entries(OFF, OFF));
    expect(nativeSkills("pi", a).has("x")).toBe(true);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("reports a stale hide in a tracked settings file", async () => {
    trust(a);
    trust(b);
    const deny = entries(OFF, NOT_A);
    await render(deny);
    git(a, "add", "-f", ".claude/settings.local.json");
    git(a, "commit", "-q", "-m", "track the override");
    const view = await render(entries(OFF, ""));
    expect(nativeSkills("claude", a).has("x")).toBe(false);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("replaces a checkout's own definition of a hidden server with the off stub, each time it comes back", async () => {
    trust(a);
    trust(b);
    const text = entries(NOT_A, OFF);
    for (let i = 0; i < 2; i++) {
      write(join(a, ".pi/mcp-adapter.json"), JSON.stringify({ mcpServers: { ctx: { command: "hand" } } }));
      const view = await render(text);
      expect(json(join(a, ".pi/mcp-adapter.json")).mcpServers.ctx).toEqual({ disabled: true });
      expect(view.needsYou.filter((n) => n.reason_code === "cannot_enforce" && (n as { agent?: string }).agent === "pi")).toEqual([]);
      expect(nativeMcp("pi", await checkoutAt(a)).has("ctx")).toBe(false);
      expect(nativeMcp("codex", await checkoutAt(a)).has("ctx")).toBe(false);
      expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
    }
  });
});
