import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import { readCodexRegion } from "../../src/agents/codex.js";
import { checkoutAt, discoverCheckouts, type Device } from "../../src/device.js";
import type { Runner } from "../../src/exec.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { applyMcp, planMcp } from "../../src/render/mcp.js";
import { applyOverrides, planOverrides, planUserOverrides } from "../../src/render/overrides.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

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
  write(join(lib, "x", "SKILL.md"), "---\nname: x\n---\n");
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
const claudeUser = () => join(home, ".claude.json");
const piUser = () => join(home, ".pi/agent/mcp-adapter.json");
const codexUser = () => join(home, ".codex/config.toml");

// Entries for skill:x and mcp:ctx, each with its reach keys written inline; "" reaches everywhere.
const policy = (x = "", ctx = x) =>
  `[mcp]\nctx = { command = "npx", args = ["-y", "ctx"]${ctx && `, ${ctx}`} }\n[skills]\nx = {${x && ` ${x} `}}\n`;
const NOT_A = `repos = { except = ["github.com/o/a"] }`;
const POLICY = policy();
const DENY_A = policy(NOT_A);

// Codex reads its project config only in trusted projects.
function trust(dir: string) {
  const file = codexUser();
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  write(file, `${current}[projects."${dir}"]\ntrust_level = "trusted"\n`);
}

const fakeClaude: Runner = async (cmd, args, opts = {}) => {
  expect(cmd).toBe("claude");
  const doc = existsSync(claudeUser()) ? json(claudeUser()) : {};
  const [, verb, , scope] = args;
  const table = scope === "user" ? (doc.mcpServers ??= {}) : (((doc.projects ??= {})[opts.cwd!] ??= {}).mcpServers ??= {});
  if (verb === "add-json") {
    if (args[4]! in table) return { status: 1, stdout: "", stderr: "already exists" };
    table[args[4]!] = JSON.parse(args[5]!);
  } else delete table[args[4]!];
  writeFileSync(claudeUser(), JSON.stringify(doc, null, 2));
  return { status: 0, stdout: "", stderr: "" };
};

async function render(text: string) {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const changed: { operation: string; item: string; summary: string }[] = [];
  const needsYou: { reason_code: string; action: string }[] = [];
  const unchanged: { items: string[]; reason_code: string }[] = [];
  const outcomes: { item: string; agent: string; scope: string; before: string; after: string; state: string }[] = [];

  const links = await planLinks(policy, device(), await renderScope(device()), state);
  const linkRes = await applyLinks(links.actions, state);
  changed.push(...linkRes.changed);
  needsYou.push(...links.needsYou, ...linkRes.needsYou);
  unchanged.push(...links.unchanged, ...linkRes.unchanged);
  outcomes.push(...(linkRes.outcomes ?? []));

  const userRes = await applyOverrides(planUserOverrides(policy, state), state);
  changed.push(...userRes.changed);
  needsYou.push(...userRes.needsYou);
  outcomes.push(...userRes.outcomes);

  for (const co of await discoverCheckouts(device())) {
    const ov = await planOverrides(policy, device(), co, state);
    const ovRes = await applyOverrides(ov.actions, state);
    changed.push(...ovRes.changed);
    needsYou.push(...ov.needsYou, ...ovRes.needsYou);
    unchanged.push(...ov.unchanged, ...ovRes.unchanged);
    outcomes.push(...(ovRes.outcomes ?? []));
  }

  const mcp = await planMcp(policy, device(), await renderScope(device()), state, { getSecret: async () => null });
  const mcpRes = await applyMcp(mcp.actions, state, { run: fakeClaude });
  changed.push(...mcpRes.changed);
  needsYou.push(...mcp.needsYou, ...mcpRes.needsYou);
  unchanged.push(...mcp.unchanged, ...mcpRes.unchanged);
  outcomes.push(...(mcpRes.outcomes ?? []));
  return { changed, needsYou, unchanged, outcomes, state, policy };
}

const linked = (p: string) => existsSync(p);

describe("a repo-scoped deny of an item given at user scope", () => {
  it("hides it in the denied checkout and leaves it visible elsewhere", async () => {
    trust(a);
    trust(b);
    await render(DENY_A);

    // Claude skills: a per-checkout override in the denied checkout, none elsewhere.
    expect(json(join(a, ".claude/settings.local.json"))).toEqual({ skillOverrides: { x: "off" } });
    expect(existsSync(join(b, ".claude/settings.local.json"))).toBe(false);
    expect(readlinkSync(join(home, ".claude/skills/x"))).toBe(join(lib, "x"));

    // Pi and Codex skills have no verified per-checkout hide, so they are demoted to the checkout.
    for (const root of [".agents/skills/x", ".pi/agent/skills/x", ".codex/skills/x"]) {
      expect(existsSync(join(home, root))).toBe(false);
    }
    expect(readlinkSync(join(b, ".agents/skills/x"))).toBe(join(lib, "x"));
    expect(existsSync(join(a, ".agents/skills/x"))).toBe(false);

    // Claude MCP has no local-scope disable; the user entry stays so undiscovered checkouts keep it.
    expect(json(claudeUser()).mcpServers).toEqual({ ctx: { type: "stdio", command: "npx", args: ["-y", "ctx"] } });
    expect(json(claudeUser()).projects?.[await realpath(a)]?.mcpServers ?? {}).toEqual({});
    expect(json(claudeUser()).projects?.[await realpath(b)]?.mcpServers ?? {}).toEqual({});

    // Pi and Codex MCP have a verified per-checkout disable: user entry stays, denied checkout hides it.
    expect(json(piUser()).mcpServers.ctx).toEqual({ command: "npx", args: ["-y", "ctx"] });
    expect(json(join(a, ".pi/mcp-adapter.json")).mcpServers).toEqual({ ctx: { disabled: true } });
    expect(existsSync(join(b, ".pi/mcp-adapter.json"))).toBe(false);
    const user = parse(readFileSync(codexUser(), "utf8")) as { mcp_servers: Record<string, unknown> };
    expect(user.mcp_servers.ctx).toEqual({ command: "npx", args: ["-y", "ctx"] });
    const denied = readFileSync(join(a, ".codex/config.toml"), "utf8");
    expect(readCodexRegion(denied)["mcp-disabled"]).toContain("[mcp_servers.ctx]");
    expect((parse(denied) as { mcp_servers: Record<string, unknown> }).mcp_servers.ctx).toEqual({ enabled: false });
    expect(existsSync(join(b, ".codex/config.toml"))).toBe(false);
  });

  it("reports the item's real state in the denied checkout", async () => {
    trust(a);
    trust(b);
    const { outcomes, needsYou } = await render(DENY_A);
    const of = (item: string, agent: string, dir: string) =>
      outcomes.find((o) => o.item === item && o.agent === agent && o.scope === `repo:${dir === a ? "github.com/o/a" : "github.com/o/b"}`);
    expect(of("skill:x", "claude", a)?.after).toBe("hidden");
    expect(of("skill:x", "claude", b)).toBeUndefined();
    expect(of("skill:x", "pi", a)).toBeUndefined();
    expect(of("mcp:ctx", "pi", a)?.after).toBe("disabled");
    expect(of("mcp:ctx", "codex", a)?.after).toBe("disabled");
    expect(of("mcp:ctx", "claude", a)).toBeUndefined();
    expect(needsYou.map((n) => n.reason_code)).toEqual(["cannot_enforce"]);
    expect(needsYou[0]!.action).toMatch(/^Claude has no per-repo off switch/);
  });

  it("is idempotent: a second run changes nothing", async () => {
    trust(a);
    trust(b);
    await render(DENY_A);
    const second = await render(DENY_A);
    expect(second.changed).toEqual([]);
    expect(second.needsYou.map((n) => n.reason_code)).toEqual(["cannot_enforce"]);
  });

  it("clears the per-checkout hide when the entry gives the repo back", async () => {
    trust(a);
    trust(b);
    await render(DENY_A);
    expect(json(join(a, ".pi/mcp-adapter.json")).mcpServers).toEqual({ ctx: { disabled: true } });
    await render(POLICY);
    expect(existsSync(join(a, ".pi/mcp-adapter.json"))).toBe(false);
    expect(existsSync(join(a, ".codex/config.toml"))).toBe(false);
    expect(existsSync(join(a, ".claude/settings.local.json"))).toBe(false);
  });

  it("hides a demoted family copy from the agent that keeps its user copy", async () => {
    trust(a);
    trust(b);
    await render(policy(`on = [{ agents = { except = ["codex"] } }, { agents = ["codex"], ${NOT_A} }]`, ""));
    // Pi still has the user copy, so its link moves to its own folder and the repo copy is filtered out.
    expect(readlinkSync(join(home, ".pi/agent/skills/x"))).toBe(join(lib, "x"));
    expect(existsSync(join(home, ".agents/skills/x"))).toBe(false);
    expect(readlinkSync(join(b, ".agents/skills/x"))).toBe(join(lib, "x"));
    expect(json(join(b, ".pi/settings.json")).skills).toEqual(["!x"]);
    expect(existsSync(join(a, ".agents/skills/x"))).toBe(false);
  });

  it("refuses to claim a hide where the checkout has no lever it can write", async () => {
    trust(a);
    trust(b);
    write(join(a, ".claude/settings.local.json"), "{}\n");
    git(a, "add", "-f", ".claude/settings.local.json");
    git(a, "commit", "-q", "-m", "tracked settings");
    const { needsYou } = await render(DENY_A);
    expect(needsYou.map((n) => n.reason_code)).toContain("cannot_enforce");
  });
});

describe("a Claude-only skill in a checkout whose .claude/skills is the shared .agents/skills", () => {
  it("links it at Claude's user scope, turned off there and on in that checkout, and clears it all when the entry goes", async () => {
    sharedFolder();
    const { needsYou, outcomes } = await render(CLAUDE_ONLY);
    expect(needsYou).toEqual([]);
    expect(readlinkSync(join(home, ".claude/skills/x"))).toBe(join(lib, "x"));
    expect(existsSync(join(a, ".agents/skills/x"))).toBe(false);
    expect(json(join(home, ".claude/settings.json"))).toEqual({ skillOverrides: { x: "off" } });
    expect(json(join(a, ".claude/settings.local.json"))).toEqual({ skillOverrides: { x: "on" } });
    expect(existsSync(join(b, ".claude/settings.local.json"))).toBe(false);
    expect(outcomes.find((o) => o.scope === "repo:github.com/o/a")).toMatchObject({ item: "skill:x", agent: "claude", after: "shown" });

    await render("");
    expect(existsSync(join(home, ".claude/skills/x"))).toBe(false);
    expect(existsSync(join(home, ".claude/settings.json"))).toBe(false);
    expect(existsSync(join(a, ".claude/settings.local.json"))).toBe(false);
  });

  it("switches the checkout's override to off when the entry excludes the repo, and back to on", async () => {
    sharedFolder();
    const denied = `[skills]\nx = { ${NOT_A} }\n`;
    const local = join(a, ".claude/settings.local.json");

    await render(CLAUDE_ONLY);
    expect(json(local)).toEqual({ skillOverrides: { x: "on" } });
    const off = await render(denied);
    expect(off.needsYou.filter((n) => n.reason_code === "hand_edited")).toEqual([]);
    expect(json(local)).toEqual({ skillOverrides: { x: "off" } });
    expect(existsSync(join(home, ".claude/settings.json"))).toBe(false);
    expect(off.outcomes.find((o) => o.scope === "repo:github.com/o/a")).toMatchObject({ item: "skill:x", before: "shown", after: "hidden" });

    const on = await render(CLAUDE_ONLY);
    expect(on.needsYou.filter((n) => n.reason_code === "hand_edited")).toEqual([]);
    expect(json(local)).toEqual({ skillOverrides: { x: "on" } });
    expect(json(join(home, ".claude/settings.json"))).toEqual({ skillOverrides: { x: "off" } });
  });

  it("refuses the fallback while Claude's user settings cannot take the off", async () => {
    sharedFolder();
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude/settings.json"), "{ not json");
    const { needsYou } = await render(CLAUDE_ONLY);
    expect(existsSync(join(home, ".claude/skills/x"))).toBe(false);
    expect(needsYou.filter((n) => n.reason_code === "no_agent_root").map((n) => n.action)).toEqual([expect.stringContaining("is not valid JSON")]);
  });
});

const CLAUDE_ONLY = `[skills]\nx = { agents = ["claude"], repos = ["github.com/o/a"] }\n`;

function sharedFolder() {
  mkdirSync(join(a, ".agents/skills"), { recursive: true });
  mkdirSync(join(a, ".claude"));
  symlinkSync("../.agents/skills", join(a, ".claude/skills"));
}

async function realpath(p: string) {
  const { realpathSync } = await import("node:fs");
  return realpathSync(p);
}
