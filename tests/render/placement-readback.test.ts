import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import { checkoutAt, discoverCheckouts, type Checkout, type Device } from "../../src/device.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective } from "../../src/policy/resolve.js";
import type { Policy } from "../../src/policy/types.js";
import { activeAgents, loadRegistry } from "../../src/agents/registry.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { renderSkillManifests } from "../../src/render/skill-manifest.js";
import { applyMcp, planMcp } from "../../src/render/mcp.js";
import { applyOverrides, planOverrides, planUserOverrides } from "../../src/render/overrides.js";
import { loadState, saveState } from "../../src/state.js";
import { settleOverlays } from "../../src/overlay.js";
import { fakeClaude, loads, type AgentId } from "../../verify/delivery/agents.js";
import { reportsOf, type Cell } from "../../verify/delivery/reported.js";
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
  needsYou: { reason_code: string; action: string; agent?: string; scope?: string }[];
  untouched: { items: string[]; reason_code: string; reason?: string; agent?: string; scope?: string }[];
  outcomes: { item: string; agent: string; scope: string; before: string; after: string; state: string; file?: string }[];
}

async function render(text: string, scope: string = "all", repoSkills: string[] = []): Promise<Rendered> {
  const { policy, errors } = parsePolicy(text, readdirSync(lib), {}, undefined, repoSkills);
  expect(errors).toEqual([]);
  const state = loadState();
  const out: Rendered = { policy, changed: [], needsYou: [], untouched: [], outcomes: [] };
  const links = await planLinks(policy, device(), await renderScope(device(), scope), state);
  const linkRes = await applyLinks(links.actions, state);
  out.changed.push(...linkRes.changed);
  out.needsYou.push(...links.needsYou, ...linkRes.needsYou);
  out.untouched.push(...links.unchanged, ...linkRes.unchanged);
  out.outcomes.push(...linkRes.outcomes);
  if (scope === "all") {
    const manifests = await renderSkillManifests(loadRegistry(policy), activeAgents(policy), state);
    out.changed.push(...manifests.changed);
    out.needsYou.push(...manifests.needsYou);
  }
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
  const mcp = await planMcp(policy, device(), await renderScope(device(), scope), state, { getSecret: async () => null });
  const mcpRes = await applyMcp(mcp.actions, state, { run: fakeClaude(home) });
  out.changed.push(...mcpRes.changed);
  out.needsYou.push(...mcp.needsYou, ...mcpRes.needsYou);
  out.untouched.push(...mcp.unchanged, ...mcpRes.unchanged);
  out.outcomes.push(...mcpRes.outcomes);
  // As sync does after render: a tracked file enplace no longer edits goes back to the repo's version.
  const end = await settleOverlays(state, (wt) => checkouts.some((co) => co.worktrees.includes(wt)));
  out.needsYou.push(...end.needsYou);
  out.untouched.push(...end.unchanged);
  saveState(state);
  return out;
}

// What the agent loads, read back from its own files (verify/delivery/agents.ts states the model of each agent).
const nativeSkills = (agent: AgentId, wt: string, checkout: string | null = wt): Set<string> => loads(agent, home, { dir: wt, checkout }).skills;
const nativeMcp = (agent: AgentId, co: Checkout): Set<string> => loads(agent, home, { dir: co.worktrees[0]!, checkout: co.path }).mcp;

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
      // A missing manual marker and a repo exclusion an agent cannot enforce are standing conditions, reported every run.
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

  it("hides a denied repo copy through an overlay on its tracked filter file", async () => {
    trust(a);
    trust(b);
    write(join(a, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    write(join(a, ".pi/settings.json"), "{}\n");
    git(a, "add", "-f", ".agents/skills/x/SKILL.md", ".pi/settings.json");
    git(a, "commit", "-q", "-m", "tracked settings");
    const view = await render(entries(OFF, NOT_A));
    expect(nativeSkills("pi", a).has("x")).toBe(false);
    expect(git(a, "ls-files", "-v", ".pi/settings.json")).toMatch(/^S /);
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

// Delivery gaps: an agent loads something other than effective() says, and the run must name the item for that agent
// and the place it runs in (verify/delivery/reported.ts decides which notes count).
describe("delivery gaps the run reports", () => {
  const PLAIN = () => join(home, "plain");
  const OUTSIDE = () => join(home, "elsewhere/z");
  interface Place { dir: string; checkout: string | null; identity: string | null; discovered: boolean; label: string }
  const place = (dir: string, identity: string | null, discovered = true): Place =>
    ({ dir, checkout: identity ? dir : null, identity, discovered, label: identity ?? "plain folder" });
  const A = () => place(a, "github.com/o/a");
  const Z = () => place(OUTSIDE(), "github.com/o/z", false);
  // A plain folder, a repo outside search_roots, and the discovered repos.
  const places = () => {
    mkdirSync(PLAIN(), { recursive: true });
    return [A(), place(b, "github.com/o/b"), place(PLAIN(), null, false), Z()];
  };
  const mkOutside = () => checkout("elsewhere/z", "git@github.com:o/z.git");

  // Every (agent, place) where the agent's own files disagree with effective() about one item, and no note covers that cell.
  function gaps(view: Rendered, kind: Cell["kind"], name: string, agents: AgentId[], where: Place[]): string[] {
    const notes = { needsYou: view.needsYou, unchanged: view.untouched };
    const found: string[] = [];
    for (const agent of agents) {
      for (const p of where) {
        const on = effective(view.policy, agent, p.identity)[kind].includes(name);
        const got = loads(agent, home, { dir: p.dir, checkout: p.checkout })[kind].has(name);
        if (on === got || reportsOf(notes, name, false, { agent, repo: p.identity, discovered: p.discovered, kind }).length) continue;
        found.push(`${agent} in ${p.label}: ${name} ${on ? "on but not loaded" : "loaded but off"}`);
      }
    }
    return found;
  }
  // A reach gap is an Unchanged note, never a Needs-you, so it neither marks the sync unclean nor refuses a change.
  const gapped = (view: Rendered, agent: AgentId, item: string, where = "") => {
    expect(view.needsYou.filter((n) => ["reach_gap", "cannot_enforce"].includes(n.reason_code) && n.agent === agent)).toEqual([]);
    const label = { claude: "Claude", codex: "Codex", pi: "Pi", antigravity: "Antigravity" }[agent];
    return view.untouched.some((u) => u.reason_code === "reach_gap" && u.agent === agent && u.items.includes(item) && !!u.reason?.startsWith(`${label} `) && u.reason.includes(where));
  };

  const NO_LEVER: AgentId[] = ["pi", "codex", "antigravity"];
  const AGENT_IDS: AgentId[] = ["claude", ...NO_LEVER];
  const demoted: Record<string, string> = {
    "everywhere except repo a": entries(OFF, NOT_A),
    "denied in repo a": entries(OFF, denyIn(NO_LEVER)),
    "user scope only": entries(OFF, `repos = ["user"]`),
  };

  // [A] links.ts demotes the user link of an agent with no skill lever into the discovered checkouts, so a plain
  // folder and a repo outside search_roots lose the skill.
  for (const [form, text] of Object.entries(demoted)) {
    it(`[A] ${form}: reports the skill an agent without a skill lever loses outside the discovered repos`, async () => {
      trust(a);
      trust(b);
      mkOutside();
      const view = await render(text);
      for (const agent of NO_LEVER) {
        expect(nativeSkills(agent, PLAIN(), null).has("x")).toBe(false);
        expect(gapped(view, agent, "skill:x")).toBe(true);
      }
      expect(gaps(view, "skills", "x", NO_LEVER, places())).toEqual([]);
    });
  }

  // [B] Claude keeps its user link and hides the skill with skillOverrides, written only in discovered checkouts.
  it("[B] claude, user scope only: reports the skill a repo outside search_roots still loads", async () => {
    trust(a);
    trust(b);
    mkOutside();
    const view = await render(entries(OFF, `repos = ["user"]`));
    expect(nativeSkills("claude", a).has("x")).toBe(false);
    expect(nativeSkills("claude", OUTSIDE()).has("x")).toBe(true);
    expect(gapped(view, "claude", "skill:x")).toBe(true);
    expect(gaps(view, "skills", "x", ["claude"], places())).toEqual([]);
  });

  // [C] Antigravity has no way to hide a repo's committed .agents/skills copy.
  const antigravityOff: Record<string, string> = {
    off: entries(OFF, OFF),
    "only claude, codex, pi": entries(OFF, `agents = ["claude", "codex", "pi"]`),
    "everywhere except antigravity": entries(OFF, `agents = { except = ["antigravity"] }`),
    "except repo a": entries(OFF, NOT_A),
    "antigravity denied in repo a": entries(OFF, denyIn(["antigravity"])),
    "user scope only": entries(OFF, `repos = ["user"]`),
  };
  for (const [form, text] of Object.entries(antigravityOff)) {
    it(`[C] ${form}: reports the repo's committed copy antigravity loads where the entry turns it off`, async () => {
      trust(a);
      trust(b);
      write(join(a, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
      git(a, "add", ".agents/skills/x");
      git(a, "commit", "-q", "-m", "team skill");
      const view = await render(text);
      expect(nativeSkills("antigravity", a).has("x")).toBe(true);
      expect(gapped(view, "antigravity", "skill:x", "github.com/o/a")).toBe(true);
      expect(gaps(view, "skills", "x", ["antigravity"], [A()])).toEqual([]);
    });
  }

  it("[C] reports the repo's copy once for a repo with a linked worktree", async () => {
    trust(a);
    trust(b);
    write(join(a, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    git(a, "add", ".agents/skills/x");
    git(a, "commit", "-q", "-m", "team skill");
    git(a, "worktree", "add", "-q", "-b", "wt", join(home, "wt-a"));
    const view = await render(entries(OFF, OFF));
    expect(nativeSkills("antigravity", join(home, "wt-a"), a).has("x")).toBe(true);
    expect(view.untouched.filter((u) => u.reason_code === "reach_gap" && u.agent === "antigravity" && u.items.includes("skill:x"))).toHaveLength(1);
  });

  // [D] --here moves no user-scope link, so an exclusion added after a full sync waits for the next full sync.
  for (const [form, text] of Object.entries(demoted)) {
    it(`[D] --here after a full sync, then "${form}": reports the skill the repo's agents keep`, async () => {
      trust(a);
      trust(b);
      await render(entries(OFF, ""));
      const view = await render(text, a);
      for (const agent of NO_LEVER) {
        expect(nativeSkills(agent, a).has("x")).toBe(true);
        expect(gapped(view, agent, "skill:x", "github.com/o/a")).toBe(true);
      }
      expect(gaps(view, "skills", "x", NO_LEVER, [A()])).toEqual([]);
    });
  }

  // The excluded skill may be off at user scope too, so no agent, Claude included, has a hide for it there.
  const offAtUser: Record<string, string> = { off: entries(OFF, OFF), "only repo b": entries(OFF, `repos = ["github.com/o/b"]`) };
  for (const [form, text] of Object.entries(offAtUser)) {
    it(`[D] --here after a full sync, then "${form}": reports the user link every agent keeps in the repo`, async () => {
      trust(a);
      trust(b);
      await render(entries(OFF, ""));
      const view = await render(text, a);
      for (const agent of AGENT_IDS) {
        expect(nativeSkills(agent, a).has("x")).toBe(true);
        expect(gapped(view, agent, "skill:x", "github.com/o/a")).toBe(true);
      }
      expect(gaps(view, "skills", "x", AGENT_IDS, [A()])).toEqual([]);
    });
  }

  it("[D] --here reports nothing once a full sync has demoted the link", async () => {
    trust(a);
    trust(b);
    const text = entries(OFF, NOT_A);
    await render(text);
    const view = await render(text, a);
    for (const agent of NO_LEVER) expect(gapped(view, agent, "skill:x")).toBe(false);
  });

  // A repo whose .claude/skills is the shared .agents/skills gets Claude's copy at user scope, which Claude's user
  // settings turn off and the checkout turns back on; --here drops the checkout's "on", so Claude keeps nothing there.
  it("[D] --here reports no claude skill its user settings already hide", async () => {
    trust(a);
    trust(b);
    mkdirSync(join(a, ".agents/skills"), { recursive: true });
    mkdirSync(join(a, ".claude"), { recursive: true });
    symlinkSync("../.agents/skills", join(a, ".claude/skills"));
    await render(entries(OFF, `agents = ["claude"], ${IN_A}`));
    expect(nativeSkills("claude", a).has("x")).toBe(true);
    const view = await render(entries(OFF, OFF), a);
    expect(nativeSkills("claude", a).has("x")).toBe(false);
    expect(gapped(view, "claude", "skill:x")).toBe(false);
  });

  // --here writes no user-scope server config either, so a server the entry now turns off there too stays in the repo.
  const serverOffAtUser: Record<string, string> = { off: entries(OFF, OFF), "only repo b": entries(`repos = ["github.com/o/b"]`, OFF) };
  for (const [form, text] of Object.entries(serverOffAtUser)) {
    it(`[D] --here after a full sync, then "${form}": reports the user server every agent keeps in the repo`, async () => {
      trust(a);
      trust(b);
      await render(entries("", OFF));
      const view = await render(text, a);
      for (const agent of AGENT_IDS) {
        expect(nativeMcp(agent, await checkoutAt(a)).has("ctx")).toBe(true);
        expect(gapped(view, agent, "mcp:ctx", "github.com/o/a")).toBe(true);
      }
      expect(gaps(view, "mcp", "ctx", AGENT_IDS, [A()])).toEqual([]);
    });
  }

  it("[D] --here reports no server once a full sync has taken it out of user scope", async () => {
    trust(a);
    trust(b);
    const text = entries(OFF, OFF);
    await render(entries("", OFF));
    await render(text);
    const view = await render(text, a);
    for (const agent of AGENT_IDS) expect(gapped(view, agent, "mcp:ctx")).toBe(false);
  });

  // [E] Antigravity has no project MCP file, so a server on only in repo a is written nowhere for it.
  it("[E] reports a server antigravity cannot get in the one repo that turns it on", async () => {
    trust(a);
    trust(b);
    git(a, "worktree", "add", "-q", "-b", "wt", join(home, "wt-a"));
    const view = await render(entries(IN_A, OFF));
    expect(nativeMcp("antigravity", await checkoutAt(a)).has("ctx")).toBe(false);
    expect(gapped(view, "antigravity", "mcp:ctx", "github.com/o/a")).toBe(true);
    expect(gaps(view, "mcp", "ctx", ["antigravity"], [A(), place(join(home, "wt-a"), "github.com/o/a")])).toEqual([]);
  });

  // Per-repo links, files and off switches are written only in discovered checkouts, so a clone of a repo an entry
  // names does not follow that entry when it is outside search_roots.
  const namedOutside: Record<string, string> = {
    "only repo z": `repos = ["github.com/o/z"]`,
    "everywhere except repo z": `repos = { except = ["github.com/o/z"] }`,
  };
  for (const [form, reach] of Object.entries(namedOutside)) {
    it(`${form}: reports what every agent does not follow in the named repo outside search_roots`, async () => {
      trust(a);
      trust(b);
      trust(OUTSIDE());
      mkOutside();
      const view = await render(both(reach));
      for (const agent of AGENT_IDS) {
        expect(gapped(view, agent, "skill:x", "github.com/o/z")).toBe(true);
        expect(gapped(view, agent, "mcp:ctx", "github.com/o/z")).toBe(true);
      }
      expect(gaps(view, "skills", "x", AGENT_IDS, places())).toEqual([]);
      expect(gaps(view, "mcp", "ctx", AGENT_IDS, places())).toEqual([]);
    });
  }

  // Skills of an agent with no lever are demoted out of user scope because repo a excludes them, so a repo outside
  // search_roots gets none of them, which is what an entry excluding z asks for.
  it("everywhere except repos a and z: reports no skill gap in z for an agent that never loads the skill there", async () => {
    trust(a);
    trust(b);
    trust(OUTSIDE());
    mkOutside();
    const view = await render(entries(OFF, `repos = { except = ["github.com/o/a", "github.com/o/z"] }`));
    for (const agent of NO_LEVER) {
      expect(loads(agent, home, { dir: OUTSIDE(), checkout: OUTSIDE() }).skills.has("x")).toBe(false);
      expect(gapped(view, agent, "skill:x", "github.com/o/z")).toBe(false);
    }
  });

  // Every agent loads a skill that only repos ship in each repo that commits it, so the entry is followed in z.
  it("a skill only repos ship, named in a repo outside search_roots: reports no gap in z", async () => {
    trust(a);
    trust(b);
    trust(OUTSIDE());
    const z = mkOutside();
    for (const dir of [a, z]) {
      for (const root of [".agents/skills", ".claude/skills"]) write(join(dir, root, "team/SKILL.md"), "---\nname: team\n---\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "team");
    }
    const view = await render(`[skills]\nteam = { repos = ["github.com/o/a", "github.com/o/z"] }\n`, "all", ["team"]);
    expect(view.policy.repoOnly).toContain("skill:team");
    for (const agent of AGENT_IDS) expect(nativeSkills(agent, z).has("team")).toBe(true);
    expect(view.untouched.filter((u) => u.reason_code === "reach_gap" && u.scope === "repo:github.com/o/z")).toEqual([]);
  });

  // An entry that includes user scope loads in z through the user config, so z needs no per-repo write to follow it.
  const userAndOutside: Record<string, { reach: string; wanted: boolean }> = {
    "user and repo z": { reach: `repos = ["user", "github.com/o/z"]`, wanted: true },
    "everywhere except user and repo z": { reach: `repos = { except = ["user", "github.com/o/z"] }`, wanted: false },
  };
  for (const [form, { reach, wanted }] of Object.entries(userAndOutside)) {
    it(`${form}: reports a gap in the named repo outside search_roots only where an agent loads something else`, async () => {
      trust(a);
      trust(b);
      trust(OUTSIDE());
      mkOutside();
      const view = await render(both(reach));
      const noted = (agent: AgentId, item: string) => view.untouched.some((u) => u.reason_code === "reach_gap" && u.agent === agent && u.scope === "repo:github.com/o/z" && u.items.includes(item));
      for (const agent of AGENT_IDS) {
        const there = loads(agent, home, { dir: OUTSIDE(), checkout: OUTSIDE() });
        expect(noted(agent, "mcp:ctx")).toBe(there.mcp.has("ctx") !== wanted);
        expect(noted(agent, "skill:x")).toBe(there.skills.has("x") !== wanted);
      }
    });
  }

  it("names no repo outside search_roots once a checkout of it is discovered", async () => {
    trust(a);
    trust(b);
    const view = await render(both(`repos = ["github.com/o/a"]`));
    expect(view.untouched.filter((u) => u.reason_code === "reach_gap" && u.scope === "repo:github.com/o/a" && u.reason?.includes("search_roots"))).toEqual([]);
  });

  // Pi and Codex turn a user server off per repo, written only in discovered checkouts.
  it("user scope only server: reports the server pi and codex still load in a repo outside search_roots", async () => {
    trust(a);
    trust(b);
    trust(OUTSIDE());
    mkOutside();
    const view = await render(entries(`repos = ["user"]`, OFF));
    for (const agent of ["pi", "codex"] as const) {
      expect(loads(agent, home, { dir: OUTSIDE(), checkout: OUTSIDE() }).mcp.has("ctx")).toBe(true);
      expect(gapped(view, agent, "mcp:ctx")).toBe(true);
    }
    expect(gaps(view, "mcp", "ctx", ["pi", "codex"], places())).toEqual([]);
  });

  // A repo another entry names says nothing about an item whose own entries never name it.
  const noteIn = (view: Rendered, item: string, repo: string) => view.untouched.some((u) => u.reason_code === "reach_gap" && u.scope === `repo:${repo}` && u.items.includes(item));
  it("user scope only server: reports no gap in a repo only another entry names", async () => {
    trust(a);
    trust(b);
    const view = await render(entries(`repos = ["user"]`, `repos = ["github.com/o/q"]`));
    expect(noteIn(view, "skill:x", "github.com/o/q")).toBe(true);
    expect(noteIn(view, "mcp:ctx", "github.com/o/q")).toBe(false);
  });

  it("user scope only skill: reports no gap in a repo only another entry names", async () => {
    trust(a);
    trust(b);
    const view = await render(entries(`repos = ["github.com/o/q"]`, `repos = ["user"]`));
    expect(noteIn(view, "mcp:ctx", "github.com/o/q")).toBe(true);
    expect(noteIn(view, "skill:x", "github.com/o/q")).toBe(false);
  });
});

// A skillOverrides "off" the repo commits must not hide a skill the entry turns on: settle puts the repo's bytes back
// once enplace owns nothing in the file, so the lever keeps an owned "on" instead.
describe("a committed claude skill hide", () => {

  it("enplace's own hide, committed, does not come back after settle when the entry gives the skill back", async () => {
    trust(a);
    trust(b);
    await render(entries(OFF, NOT_A));
    git(a, "add", "-f", ".claude/settings.local.json");
    git(a, "commit", "-q", "-m", "track the override");
    const view = await render(entries(OFF, ""));
    expect(nativeSkills("claude", a).has("x")).toBe(true);
    expect(json(join(a, ".claude/settings.local.json")).skillOverrides).toEqual({ x: "on" });
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
    expect((await render(entries(OFF, ""))).changed).toEqual([]);
  });

  it("a hand-written off in the committed .claude/settings.json is turned back on in the local settings", async () => {
    trust(a);
    trust(b);
    write(join(a, ".claude/settings.json"), `${JSON.stringify({ skillOverrides: { x: "off" } }, null, 2)}\n`);
    git(a, "add", ".claude/settings.json");
    git(a, "commit", "-q", "-m", "team settings");
    const view = await render(entries(OFF, ""));
    expect(nativeSkills("claude", a).has("x")).toBe(true);
    expect(nativeSkills("claude", b).has("x")).toBe(true);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);

    // Once the entry turns x off in a, the "on" goes and the repo's own off stands.
    await render(entries(OFF, NOT_A));
    expect(nativeSkills("claude", a).has("x")).toBe(false);
    expect(existsSync(join(a, ".claude/settings.local.json")) ? json(join(a, ".claude/settings.local.json")).skillOverrides?.x : undefined).not.toBe("on");
  });

  it("a hand-written off in a committed .claude/settings.local.json is reported, not overwritten", async () => {
    trust(a);
    trust(b);
    write(join(a, ".claude/settings.local.json"), `${JSON.stringify({ skillOverrides: { x: "off" } }, null, 2)}\n`);
    git(a, "add", "-f", ".claude/settings.local.json");
    git(a, "commit", "-q", "-m", "team settings");
    const view = await render(entries(OFF, ""));
    expect(json(join(a, ".claude/settings.local.json")).skillOverrides).toEqual({ x: "off" });
    expect(view.needsYou.filter((n) => n.reason_code === "tracked_settings" && n.agent === "claude").map((n) => n.scope)).toEqual(["repo:github.com/o/a"]);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("a hand-written off in a committed .claude/settings.local.json is reported once for a repo with a linked worktree", async () => {
    trust(a);
    trust(b);
    write(join(a, ".claude/settings.local.json"), `${JSON.stringify({ skillOverrides: { x: "off" } }, null, 2)}\n`);
    git(a, "add", "-f", ".claude/settings.local.json");
    git(a, "commit", "-q", "-m", "team settings");
    git(a, "worktree", "add", "-q", "-b", "wt", join(home, "wt-a"));
    const view = await render(entries(OFF, ""));
    expect(view.needsYou.filter((n) => n.reason_code === "tracked_settings" && n.agent === "claude").map((n) => n.scope)).toEqual(["repo:github.com/o/a"]);
  });
});
