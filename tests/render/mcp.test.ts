import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import { readCodexRegion } from "../../src/agents/codex.js";
import type { Device } from "../../src/device.js";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { inspectOverlays, parkOverlays, settleOverlays } from "../../src/overlay.js";
import { applyMcp, planMcp, type McpApplyOptions } from "../../src/render/mcp.js";
import { serverHash } from "../../src/agents/mcpserver.js";
import { SecretLocked } from "../../src/secrets.js";
import { loadState, saveState, stateFile } from "../../src/state.js";
import { mcpLocation, ownedAt, setOwned } from "../../src/surfaces.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let claudeCalls: { args: string[]; cwd?: string }[];
let secrets: Record<string, string>;
let locked: string[];
let doubled: string[];

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  claudeCalls = [];
  secrets = { DATADOG_TOKEN: "tok-1234-secret" };
  locked = [];
  doubled = [];
  // Pi loads project resources only in trusted folders; the fixtures live under a trusted home.
  write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [home]: true }));
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const read = (p: string) => readFileSync(p, "utf8");
const json = (p: string) => JSON.parse(read(p));
const claudeJson = () => join(home, ".claude.json");
const codexUser = () => join(home, ".codex/config.toml");
const piUser = () => join(home, ".pi/agent/mcp-adapter.json");

function repo(name: string, remote: string): string {
  const dir = join(home, "code", name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", remote);
  return dir;
}

const fakeClaude: Runner = async (cmd, args, opts = {}) => {
  expect(cmd).toBe("claude");
  claudeCalls.push({ args, cwd: opts.cwd });
  const doc = existsSync(claudeJson()) ? json(claudeJson()) : {};
  const [, verb, , scope] = args;
  const table = scope === "user" ? (doc.mcpServers ??= {}) : (((doc.projects ??= {})[opts.cwd!] ??= {}).mcpServers ??= {});
  if (verb === "add-json") {
    if (args[4]! in table) return { status: 1, stdout: "", stderr: "already exists" };
    table[args[4]!] = JSON.parse(args[5]!);
  } else delete table[args[4]!];
  writeFileSync(claudeJson(), JSON.stringify(doc, null, 2));
  return { status: 0, stdout: "", stderr: "" };
};

const device = (): Device => ({ device: "t", repo: join(home, "lib"), searchRoots: [join(home, "code")], linkKind: "symlink" });

const OFF = "agents = []";
const ALL = `agents = "all"`;
const PI = `agents = ["pi"]`;
const CODEX = `agents = ["codex"]`;
const EXTRA = `[mcp.extra]\ncommand = "x"\n${CODEX}\n`;
const ACME = `repos = ["github.com/acme/*"]`;
const SIDE = `repos = ["github.com/friend/side-project"]`;

// The three servers with each one's reach keys; a server left out is off.
const defs = (reach: Partial<Record<"datadog" | "atlas" | "ctx", string>> = {}) => `[mcp.datadog]
command = "{home}/.local/bin/node"
args    = ["{home}/code/datadog-mcp/index.js"]
env     = ["DATADOG_TOKEN"]
${reach.datadog ?? OFF}
[mcp.atlas]
url       = "https://atlas.acme.com/mcp"
sensitive = true
${reach.atlas ?? OFF}
[mcp.ctx]
command = "npx"
args    = ["-y", "ctx"]
${reach.ctx ?? OFF}
`;

async function run(text: string, opts: McpApplyOptions = {}) {
  const { policy, errors } = parsePolicy(text, []);
  expect(errors).toEqual([]);
  const state = loadState();
  const getSecret = async (n: string) => {
    if (locked.includes(n)) throw new SecretLocked(n, "the macOS keychain");
    return secrets[n] ?? null;
  };
  const plan = await planMcp(policy, device(), await renderScope(device()), state, { getSecret, inBothStores: async (names) => names.filter((n) => doubled.includes(n)).map((name) => ({ name, store: "the macOS keychain", file: "/cfg/secrets.toml" })) });
  const result = await applyMcp(plan.actions, state, { run: fakeClaude, ...opts });
  const settled = await settleOverlays(state, () => true);
  saveState(state);
  return { plan, result, needsYou: [...plan.needsYou, ...result.needsYou, ...settled.needsYou] };
}

describe("MCP rendering", () => {
  it("renders Datadog for Pi only in side-project", async () => {
    const deck = repo("side-project", "git@github.com:friend/side-project.git");
    const other = repo("other", "git@github.com:o/other.git");
    const { needsYou } = await run(defs({ datadog: `${PI}\n${SIDE}` }));
    expect(json(join(deck, ".pi/mcp-adapter.json"))).toEqual({
      mcpServers: {
        datadog: { command: `${home}/.local/bin/node`, args: [`${home}/code/datadog-mcp/index.js`], env: { DATADOG_TOKEN: "tok-1234-secret" } },
      },
    });
    expect(read(join(deck, ".git/info/exclude"))).toContain("/.pi/mcp-adapter.json");
    expect(read(join(other, ".git/info/exclude"))).not.toContain(NAME);
    expect(claudeCalls).toEqual([]);
    for (const p of [join(deck, ".codex/config.toml"), join(other, ".pi/mcp-adapter.json"), piUser(), codexUser()]) expect(existsSync(p)).toBe(false);
    expect(needsYou).toEqual([]);
  });

  it("atlas per Acme repo for all three: one Claude and Codex write per repo, Pi per worktree", async () => {
    const a = repo("a", "https://github.com/acme/a");
    const b = repo("b", "git@github.com:acme/b.git");
    const wt = join(home, "code/a-wt");
    git(a, "worktree", "add", "-q", "-b", "side", wt);
    const text = defs({ atlas: ACME });
    const first = await run(text);
    const atlas = { url: "https://atlas.acme.com/mcp" };
    expect(claudeCalls.map((c) => [c.args.slice(0, 5).join(" "), c.cwd]).sort()).toEqual([
      ["mcp add-json -s local atlas", a], ["mcp add-json -s local atlas", b],
    ]);
    expect(JSON.parse(claudeCalls[0]!.args[5]!)).toEqual({ type: "http", ...atlas });
    for (const d of [a, wt, b]) expect(json(join(d, ".pi/mcp-adapter.json")).mcpServers).toEqual({ atlas });
    for (const d of [a, b]) expect(parse(read(join(d, ".codex/config.toml")))).toEqual({ mcp_servers: { atlas } });
    expect(existsSync(join(wt, ".codex/config.toml"))).toBe(false);
    expect(first.result.changed.length).toBe(7);

    claudeCalls = [];
    const again = await run(text);
    expect(claudeCalls).toEqual([]);
    expect(again.plan.actions.filter((x) => x.kind !== "exclude")).toEqual([]);
    expect(again.result.changed).toEqual([]);
  });

  it("a server given everywhere is written once at user scope per agent", async () => {
    repo("a", "https://github.com/acme/a");
    write(codexUser(), 'model = "m"\n');
    await run(defs({ ctx: ALL }));
    expect(claudeCalls.map((c) => c.args.slice(0, 5).join(" "))).toEqual(["mcp add-json -s user ctx"]);
    expect(json(piUser()).mcpServers).toEqual({ ctx: { command: "npx", args: ["-y", "ctx"] } });
    const text = read(codexUser());
    expect(text.startsWith('model = "m"\n')).toBe(true);
    expect(Object.keys(readCodexRegion(text))).toEqual(["mcp"]);
    expect(parse(text)).toMatchObject({ model: "m", mcp_servers: { ctx: { command: "npx", args: ["-y", "ctx"] } } });
    expect(existsSync(join(home, "code/a/.pi/mcp-adapter.json"))).toBe(false);
  });

  it("taking a server off removes only what enplace added", async () => {
    write(piUser(), `{\n  "mcpServers": {\n    "mine": { "command": "x" }\n  }\n}\n`);
    write(claudeJson(), JSON.stringify({ mcpServers: { mine: { type: "stdio", command: "x" } } }));
    await run(defs({ ctx: ALL }));
    claudeCalls = [];
    await run(defs());
    expect(claudeCalls.map((c) => c.args.join(" "))).toEqual(["mcp remove -s user ctx"]);
    expect(read(piUser())).toBe(`{\n  "mcpServers": {\n    "mine": { "command": "x" }\n  }\n}\n`);
    expect(json(claudeJson()).mcpServers).toEqual({ mine: { type: "stdio", command: "x" } });
    expect(existsSync(codexUser())).toBe(false);
    expect(Object.keys(loadState().hashes)).toEqual([]);
  });

  it.each([
    ["owned server edited by hand", "managed_field_changed", true],
    ["unowned server with the same name", "definition_conflict", false],
  ])("%s is reported and left alone", async (_label, code, ownedFirst) => {
    const text = defs({ ctx: PI });
    if (ownedFirst) await run(text);
    const edited = `{"mcpServers":{"ctx":{"command":"other"}}}`;
    write(piUser(), edited);
    const { needsYou } = await run(text.replace('"-y", "ctx"', '"-y", "ctx@2"'));
    expect(needsYou.map((n) => n.reason_code)).toEqual([code]);
    expect(read(piUser())).toBe(edited);
  });

  it.each([
    ["untrusted", "", ["codex_untrusted"]],
    ["trusted", "trusted", []],
  ])("%s Codex project: file written, needsYou lists untrusted", async (_label, trust, codes) => {
    const a = repo("a", "https://github.com/acme/a");
    if (trust) write(codexUser(), `[projects."${a}"]\ntrust_level = "trusted"\n`);
    const { needsYou } = await run(defs({ atlas: ACME }));
    expect(parse(read(join(a, ".codex/config.toml")))).toEqual({ mcp_servers: { atlas: { url: "https://atlas.acme.com/mcp" } } });
    expect(needsYou.map((n) => n.reason_code)).toEqual(codes);
    if (codes.length) expect(needsYou[0]!.action).toContain(a);
  });

  it("leaves a tracked project file alone when Codex does not trust the project", async () => {
    const a = repo("a", "https://github.com/acme/a");
    write(join(a, ".codex/config.toml"), "x = 1\n");
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "x");
    const { needsYou } = await run(defs({ atlas: `agents = ["codex"]\n${ACME}` }));
    expect(needsYou.map((n) => n.reason_code)).toEqual(["codex_untrusted"]);
    expect(read(join(a, ".codex/config.toml"))).toBe("x = 1\n");
  });

  it("replaces a repo's own Codex server in place, turns it off in place, and puts the repo's table back", async () => {
    const a = repo("a", "https://github.com/acme/a");
    const file = join(a, ".codex/config.toml");
    const team = `model = "m"\n\n[mcp_servers.ctx]\ncommand = "team"\n`;
    write(file, team);
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "team");
    write(codexUser(), `[projects.${JSON.stringify(a)}]\ntrust_level = "trusted"\n`);
    const flagged = () => git(a, "ls-files", "-v", "--", ".codex/config.toml").startsWith("S ");

    expect((await run(defs({ ctx: `${CODEX}\n${ACME}` }))).needsYou).toEqual([]);
    expect((parse(read(file)) as { mcp_servers: Record<string, unknown> }).mcp_servers.ctx).toEqual({ command: "npx", args: ["-y", "ctx"] });
    expect(flagged()).toBe(true);

    expect((await run(defs({ ctx: `on = [{ ${CODEX}, repos = { except = ["github.com/acme/*"] } }]` }))).needsYou).toEqual([]);
    expect((parse(read(file)) as { mcp_servers: Record<string, unknown> }).mcp_servers.ctx).toEqual({ command: "team", enabled: false });

    await run("");
    expect(read(file)).toBe(team);
    expect(flagged()).toBe(false);
  });

  it("replaces a repo's own Codex server in place when the server also reaches user scope", async () => {
    const a = repo("a", "https://github.com/acme/a");
    const file = join(a, ".codex/config.toml");
    write(file, `model = "m"\n\n[mcp_servers.ctx]\ncommand = "team"\n`);
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "team");
    write(codexUser(), `[projects.${JSON.stringify(a)}]\ntrust_level = "trusted"\n`);

    expect((await run(defs({ ctx: CODEX }))).needsYou).toEqual([]);
    expect((parse(read(file)) as { mcp_servers: Record<string, unknown> }).mcp_servers.ctx).toEqual({ command: "npx", args: ["-y", "ctx"] });
  });

  it("plans a tracked Pi file in a worktree nested under the repo against that worktree", async () => {
    const a = repo("a", "https://github.com/acme/a");
    const team = `{
  "mcpServers": { "ctx": { "command": "team" } }
}
`;
    write(join(a, ".pi/mcp-adapter.json"), team);
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "team");
    const nested = join(a, ".claude/worktrees/n");
    git(a, "worktree", "add", "-q", "-b", "n", nested);
    const file = join(nested, ".pi/mcp-adapter.json");
    const flagged = (d: string) => git(d, "ls-files", "-v", "--", ".pi/mcp-adapter.json").startsWith("S ");

    expect((await run(defs({ ctx: `${PI}
${ACME}` }))).needsYou).toEqual([]);
    expect(json(file).mcpServers.ctx).toEqual({ command: "npx", args: ["-y", "ctx"] });

    const { plan, needsYou } = await run("");
    expect(plan.actions.filter((x) => x.kind === "json" && x.file === file)).toHaveLength(1);
    expect(needsYou).toEqual([]);
    expect(read(file)).toBe(team);
    expect(flagged(nested)).toBe(false);
  });

  it("labels the repo's Pi server a tracked overlay edits as mcp, not skill", async () => {
    const a = repo("a", "https://github.com/acme/a");
    write(join(a, ".pi/mcp-adapter.json"), `{
  "mcpServers": { "ctx": { "command": "team" } }
}
`);
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "team");
    const items = async () => (await inspectOverlays(loadState(), () => true)).unchanged.flatMap((u) => u.items);

    await run(defs({ ctx: `${PI}
${ACME}` }));
    expect(await items()).toEqual(["mcp:ctx"]);
    await run(defs({ ctx: `on = [{ ${PI}, repos = { except = ["github.com/acme/*"] } }]` }));
    expect(await items()).toEqual(["mcp:ctx"]);
  });

  it("leaves a repo's own server as the repo has it where the entry picks the repo's copy", async () => {
    const a = repo("a", "https://github.com/acme/a");
    const file = join(a, ".codex/config.toml");
    const team = `model = "m"

[mcp_servers.ctx]
command = "team"
`;
    write(file, team);
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "team");
    write(codexUser(), `[projects.${JSON.stringify(a)}]
trust_level = "trusted"
`);

    const { needsYou } = await run(defs({ ctx: `${CODEX}
${ACME}
repo_copy = { ${CODEX}, ${ACME} }` }));

    expect(needsYou).toEqual([]);
    expect(read(file)).toBe(team);
    expect(git(a, "ls-files", "-v", "--", ".codex/config.toml").startsWith("S ")).toBe(false);
  });

  it("a release-only pass over a tracked Codex file writes nothing and reports nothing", async () => {
    const a = repo("a", "https://github.com/acme/a");
    const file = join(a, ".codex/config.toml");
    const team = `[mcp_servers.ctx]\ncommand = "npx"\nargs = ["-y", "ctx"]\n`;
    write(file, team);
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "team");
    write(codexUser(), `[projects.${JSON.stringify(a)}]\ntrust_level = "trusted"\n`);
    const state = loadState();
    setOwned(state, mcpLocation("codex", file), { ctx: serverHash({ command: "npx", args: ["-y", "ctx"] }) });
    saveState(state);
    const { needsYou } = await run(`${defs({})}[agents.codex.mcp]\nignore = ["ctx"]\n`);
    expect(needsYou).toEqual([]);
    expect(read(file)).toBe(team);
  });

  it("does not report a hide that a hand-edited Codex region blocked", async () => {
    await run(defs({ ctx: ALL }));
    const file = codexUser();
    const edited = read(file).replace("[mcp_servers.ctx]", "# user note\n[mcp_servers.ctx]");
    write(file, edited);
    const result = await applyMcp([{ kind: "codex", file, scope: "user", desired: {}, hide: ["another"] }], loadState());
    expect(result.needsYou.map((n) => n.reason_code)).toContain("hand_edited");
    expect(read(file)).toBe(edited);
    expect(result.changed).toEqual([]);
    expect(result.outcomes.filter((o) => o.state === "applied")).toEqual([]);
  });

  it("formatting-only differences are unchanged (normalized compare, protects Pi approval hashes)", async () => {
    const text = defs({ datadog: ALL });
    await run(text);
    const reformatted = `{"mcpServers": {"datadog": {"env": {"DATADOG_TOKEN": "tok-1234-secret"},\n"args": ["${home}/code/datadog-mcp/index.js"], "command": "${home}/.local/bin/node"}}}`;
    write(piUser(), reformatted);
    const codexText = read(codexUser()).replace(/^args = .*$/m, (l) => l.replace(/, /g, ",   "));
    write(codexUser(), codexText);
    const { plan, result } = await run(text);
    expect(read(piUser())).toBe(reformatted);
    expect(read(codexUser())).toBe(codexText);
    expect(plan.actions.filter((x) => x.kind !== "exclude")).toEqual([]);
    expect(result.changed).toEqual([]);
    expect(plan.unchanged.length).toBeGreaterThan(0);
  });

  it.each([
    ["once", 1, "applied"],
    ["every time", 2, "conflict"],
  ])("concurrent write %s: hash recheck, re-read, retry once, never clobber", async (_label, writes, outcome) => {
    write(codexUser(), 'model = "a"\n');
    let n = 0;
    const beforeReplace = (path: string) => {
      if (path === codexUser() && n < writes) writeFileSync(path, `model = "a"\nwriter = ${++n}\n`);
    };
    const { needsYou } = await run(defs({ ctx: ALL }), { beforeReplace });
    const text = read(codexUser());
    if (outcome === "applied") {
      expect(parse(text)).toMatchObject({ writer: 1, mcp_servers: { ctx: { command: "npx" } } });
      expect(needsYou).toEqual([]);
    } else {
      expect(text).toBe(`model = "a"\nwriter = 2\n`);
      expect(needsYou.map((x) => x.reason_code)).toEqual(["write_conflict"]);
      expect(Object.keys(loadState().hashes).some((k) => k.includes("config.toml"))).toBe(false);
    }
  });

  it("secret values go only to native local files, never enplace.toml or state", async () => {
    const deck = repo("side-project", "git@github.com:friend/side-project.git");
    const text = defs({ datadog: SIDE });
    const policyFile = join(home, "lib/enplace.toml");
    write(policyFile, text);
    await run(read(policyFile));
    const value = secrets.DATADOG_TOKEN!;
    expect(read(policyFile)).not.toContain(value);
    expect(read(stateFile())).not.toContain(value);
    expect(read(join(deck, ".pi/mcp-adapter.json"))).toContain(value);
    expect(read(join(deck, ".codex/config.toml"))).toContain(value);
    expect(claudeCalls[0]!.args.join(" ")).toContain(value);
  });

  it("a missing credential still configures the server and asks for the credential", async () => {
    secrets = {};
    const { needsYou } = await run(defs({ datadog: PI }));
    expect(json(piUser()).mcpServers.datadog).toEqual({ command: `${home}/.local/bin/node`, args: [`${home}/code/datadog-mcp/index.js`] });
    expect(needsYou).toEqual([expect.objectContaining({ reason_code: "credential_missing" })]);
    expect(needsYou[0]!.action).toContain(`${NAME} secret set DATADOG_TOKEN`);
  });

  it('[external] connectors listed as off when connectors="off"', async () => {
    const settings = join(home, ".claude/settings.json");
    write(settings, `{\n  "theme": "dark"\n}\n`);
    const text = `[agents.claude]\nconnectors = "off"\n`;
    write(join(home, "lib/devices/t.toml"),
      `[external."connector:notion"]\nowner = "claude.ai"\nagents = ["claude"]\nprovides = ["mcp:notion"]\ncontrol = "none"\n` +
      `[external."plugin:org-skills"]\nowner = "Acme org"\nagents = ["claude"]\nprovides = ["skill:org-skills:executing-plans"]\ncontrol = "none"\n`);
    const { plan } = await run(text);
    expect(read(settings)).toBe(`{\n  "theme": "dark",\n  "disableClaudeAiConnectors": true\n}\n`);
    expect(plan.unchanged.filter((u) => u.reason_code === "connectors_off").map((u) => u.items)).toEqual([["mcp:notion"]]);

    write(settings, `{\n  "theme": "dark",\n  "disableClaudeAiConnectors": false\n}\n`);
    const second = await run(text);
    expect(second.needsYou.map((n) => n.reason_code)).toEqual(["managed_field_changed"]);
    expect(json(settings).disableClaudeAiConnectors).toBe(false);
  });

  it("a server added by hand inside the enplace Codex region survives and is reported", async () => {
    const text = defs({ ctx: ALL });
    await run(text);
    const edited = read(codexUser()).replace(/^# enplace managed region end/m, '[mcp_servers.foo]\ncommand = "f"\n# enplace managed region end');
    write(codexUser(), edited);
    const { needsYou } = await run(text.replace('"-y", "ctx"', '"-y", "ctx@2"'));
    expect(needsYou.map((n) => n.reason_code)).toEqual(["hand_edited"]);
    expect(read(codexUser())).toBe(edited);
  });

  it.each([
    ["equal", '"-y", "ctx"', true, false, []],
    ["different", '"-y", "ctx@2"', true, false, ["definition_conflict"]],
    ["no longer given, then edited by hand", '"-y", "ctx"', false, true, ["outside_region"]],
  ])("an adopted Codex table outside the region is never rewritten through it (%s)", async (_label, args, given, edited, codes) => {
    let outside = `[mcp_servers.ctx]\ncommand = "npx"\nargs = [${args}]\n`;
    write(codexUser(), outside);
    const loc = mcpLocation("codex", codexUser());
    const hash = serverHash((parse(outside) as { mcp_servers: Record<string, Record<string, unknown>> }).mcp_servers.ctx!);
    const state = loadState();
    setOwned(state, loc, { ctx: hash });
    saveState(state);
    if (edited) write(codexUser(), (outside = outside.replace("\"ctx\"]", "\"ctx@3\"]")));
    const { needsYou } = await run(defs({ ctx: given ? CODEX : OFF }) + EXTRA);
    const text = read(codexUser());
    expect(text.startsWith(outside)).toBe(true);
    expect(parse(text.slice(outside.length))).toEqual({ mcp_servers: { extra: { command: "x" } } });
    expect(needsYou.map((n) => n.reason_code)).toEqual(codes);
    expect(loadState().hashes[`mcp:${loc}#ctx`]).toBe(hash);
  });

  it("removes an unedited adopted Codex table outside the region once no entry gives it", async () => {
    const outside = `[mcp_servers.ctx]\ncommand = "npx"\nargs = ["-y", "ctx"]\n`;
    write(codexUser(), outside);
    const loc = mcpLocation("codex", codexUser());
    const state = loadState();
    setOwned(state, loc, { ctx: serverHash((parse(outside) as { mcp_servers: Record<string, Record<string, unknown>> }).mcp_servers.ctx!) });
    saveState(state);
    const { needsYou } = await run(defs() + EXTRA);
    expect(parse(read(codexUser()))).toEqual({ mcp_servers: { extra: { command: "x" } } });
    expect(needsYou).toEqual([]);
    expect(loadState().hashes[`mcp:${loc}#ctx`]).toBeUndefined();
  });

  it.each([
    ["Pi", () => piUser(), `{"mcpServers": {"datadog": {"env": {"DATADOG_TOKEN": "tok-1234-secret"`],
    ["Codex", () => codexUser(), `[mcp_servers.datadog]\nenv = { DATADOG_TOKEN = "tok-1234-secret"\n`],
  ])("a malformed %s file is reported without echoing its contents", async (_label, file, broken) => {
    write(file(), broken);
    const { needsYou } = await run(defs({ datadog: ALL }));
    const text = JSON.stringify(needsYou);
    expect(text).toMatch(/not valid (JSON|TOML)/);
    expect(text).not.toContain("tok-1234");
  });

  it.each([
    ["claude", () => claudeJson(), "claude"],
    ["pi", () => piUser(), "pi"],
    ["codex", () => codexUser(), "codex"],
  ])("a credential that cannot be read keeps the working %s entry", async (agentId, fileOf, only) => {
    const sole = { datadog: `agents = ["${only}"]` };
    const first = defs(sole).replace('args    = ["{home}/code/datadog-mcp/index.js"]', 'args    = ["one"]');
    await run(first);
    const before = read(fileOf());
    expect(before).toContain("tok-1234-secret");

    secrets = {};
    claudeCalls = [];
    const changed = defs(sole).replace('args    = ["{home}/code/datadog-mcp/index.js"]', 'args    = ["two"]');
    const { needsYou } = await run(changed);
    expect(needsYou.map((n) => n.reason_code)).toEqual(["credential_missing"]);
    expect(read(fileOf())).toBe(before);
    // Rewriting a project-scope Pi or Codex server would also change its approval hash.
    expect(claudeCalls).toEqual([]);
  });

  it("a credential in a store this session cannot unlock keeps the entry and does not ask to store it again", async () => {
    const sole = { datadog: `agents = ["pi"]` };
    await run(defs(sole));
    const before = read(piUser());
    expect(before).toContain("tok-1234-secret");

    locked = ["DATADOG_TOKEN"];
    const { needsYou, plan } = await run(defs(sole).replace('args    = ["{home}/code/datadog-mcp/index.js"]', 'args    = ["two"]'));
    expect(needsYou.map((n) => n.reason_code)).toEqual(["credential_unreadable"]);
    expect(plan.unchanged.filter((u) => u.items.includes("mcp:datadog")).map((u) => u.reason_code)).toEqual(["credential_unreadable"]);
    expect(needsYou[0]!.action).not.toContain("secret set");
    expect(read(piUser())).toBe(before);
  });

  it("a locked credential is not reported when every entry already matches the policy", async () => {
    const chat = (reach: string, port = 3118) => `[mcp.chat]\nurl = "https://chat.acme.com/mcp"\n${reach}\n[mcp.chat.oauth]\nclient_id = "app-1"\ncallback_port = ${port}\nclient_secret = "CHAT_SECRET"\n`;
    secrets.CHAT_SECRET = "shh-1";
    const policy = defs({ datadog: `agents = ["claude", "codex", "pi"]` }) + chat(`agents = ["claude", "codex", "pi"]`);
    expect((await run(policy)).needsYou).toEqual([]);
    const files = [claudeJson(), codexUser(), piUser()];
    const before = files.map(read);

    locked = ["DATADOG_TOKEN", "CHAT_SECRET"];
    const same = await run(policy);
    expect(same.needsYou).toEqual([]);
    expect(same.plan.unchanged.filter((u) => u.reason_code !== "in_sync")).toEqual([]);
    expect(files.map(read)).toEqual(before);

    const changed = await run(policy.replace("3118", "4000"));
    expect(changed.needsYou.map((n) => n.reason_code)).toEqual(["credential_unreadable"]);
    expect(changed.needsYou[0]!.action).toContain("CHAT_SECRET");
    expect(files.map(read)).toEqual(before);
  });

  it("a locked credential is reported while any agent still lacks the entry", async () => {
    await run(defs({ datadog: PI }));
    locked = ["DATADOG_TOKEN"];
    const { needsYou } = await run(defs({ datadog: `agents = ["codex", "pi"]` }));
    expect(needsYou.map((n) => n.reason_code)).toEqual(["credential_unreadable"]);
  });

  it("a locked credential is not reported for a parked tracked file", async () => {
    const a = repo("a", "https://github.com/acme/a");
    write(join(a, ".pi/mcp-adapter.json"), `{ "mcpServers": {} }\n`);
    git(a, "add", "-A");
    git(a, "commit", "-q", "-m", "team");
    const policy = defs({ datadog: `${PI}\n${ACME}` });
    await run(policy);
    const state = loadState();
    await parkOverlays(state, () => true, false);
    saveState(state);
    locked = ["DATADOG_TOKEN"];
    const { needsYou, plan } = await run(policy);
    expect(needsYou).toEqual([]);
    expect(plan.unchanged.map((u) => u.reason_code)).toContain("overlay_parked");
  });

  it("a locked credential is reported when an entry was written without it", async () => {
    secrets = {};
    await run(defs({ datadog: PI }));
    locked = ["DATADOG_TOKEN"];
    expect((await run(defs({ datadog: PI }))).needsYou.map((n) => n.reason_code)).toEqual(["credential_unreadable"]);
  });

  it("a locked credential is reported when another credential of the same server changed", async () => {
    secrets.OTHER_TOKEN = "one";
    const policy = defs({ datadog: PI }).replace('"DATADOG_TOKEN"', '"DATADOG_TOKEN", "OTHER_TOKEN"');
    await run(policy);
    locked = ["DATADOG_TOKEN"];
    expect((await run(policy)).needsYou).toEqual([]);
    secrets.OTHER_TOKEN = "two";
    expect((await run(policy)).needsYou.map((n) => n.reason_code)).toEqual(["credential_unreadable"]);
  });

  it("a credential held in both the platform store and the fallback file is reported once, with the file copy to delete", async () => {
    doubled = ["DATADOG_TOKEN"];
    const { needsYou } = await run(defs({ datadog: ALL }));
    expect(needsYou.filter((n) => n.reason_code === "secret_in_two_stores").map((n) => n.action)).toEqual([
      "DATADOG_TOKEN is in both the macOS keychain and /cfg/secrets.toml. A session that cannot reach the macOS keychain, such as one over SSH, uses the file copy, so agents can get a different value depending on where sync runs. Delete DATADOG_TOKEN from /cfg/secrets.toml; if the file copy is the value you want, first run enplace secret set DATADOG_TOKEN from a desktop session.",
    ]);
  });

  it("drops a Claude local location whose checkout is gone instead of reporting a missing command", async () => {
    const gone = join(home, "code/deleted");
    write(claudeJson(), JSON.stringify({ projects: { [gone]: { mcpServers: { atlas: { command: "npx" } } } } }));
    const loc = mcpLocation("claude", gone);
    const state = loadState();
    setOwned(state, loc, { atlas: "abc" });
    saveState(state);
    claudeCalls = [];
    const { needsYou, plan } = await run(defs({ ctx: ALL }));
    expect(needsYou).toEqual([]);
    expect(plan.drop).toEqual([loc]);
    expect(claudeCalls.filter((c) => c.cwd !== undefined)).toEqual([]);
    expect(Object.keys(loadState().hashes).filter((k) => k.startsWith(`mcp:${loc}#`))).toEqual([]);
    expect(json(claudeJson()).projects[gone].mcpServers).toEqual({ atlas: { command: "npx" } });

    const again = await run(defs({ ctx: ALL }));
    expect(again.needsYou).toEqual([]);
    expect(again.plan.drop).toEqual([]);
  });

  it("does not re-add a server the user removed from outside the Codex region during a held render", async () => {
    const outside = `[mcp_servers.ctx]\ncommand = "npx"\nargs = ["-y", "ctx"]\n`;
    write(codexUser(), outside);
    const loc = mcpLocation("codex", codexUser());
    const hash = serverHash((parse(outside) as { mcp_servers: Record<string, Record<string, unknown>> }).mcp_servers.ctx!);
    const state = loadState();
    setOwned(state, loc, { ctx: hash });
    saveState(state);
    // The user removes it with `codex mcp remove`; the clone is dirty, so the sync holds removals.
    write(codexUser(), "");
    const { policy, errors } = parsePolicy(defs({ ctx: ALL, datadog: ALL }), []);
    expect(errors).toEqual([]);
    const plan = await planMcp(policy, device(), await renderScope(device()), state, { getSecret: async (n) => secrets[n] ?? null, hold: true });
    await applyMcp(plan.actions, state, { run: fakeClaude, hold: true });
    const region = readCodexRegion(read(codexUser()));
    expect(region.mcp ?? "").not.toContain("[mcp_servers.ctx]");
    expect(region.mcp ?? "").toContain("[mcp_servers.datadog]");
    expect(plan.unchanged.filter((u) => u.reason_code === "removal_pending").map((u) => u.items)).toEqual([["mcp:ctx"]]);
  });

  it("a Claude project entry keyed differently keeps owned servers instead of re-adding them", async () => {
    const a = repo("a", "https://github.com/acme/a");
    const text = defs({ atlas: `agents = ["claude"]\n${ACME}` });
    await run(text);
    const doc = json(claudeJson());
    doc.projects = { [a.toUpperCase()]: doc.projects[a] };
    writeFileSync(claudeJson(), JSON.stringify(doc));
    claudeCalls = [];
    const again = await run(text);
    expect(claudeCalls).toEqual([]);
    expect(again.needsYou).toEqual([]);
    await run(defs());
    expect(claudeCalls.map((c) => [c.args.join(" "), c.cwd])).toEqual([["mcp remove -s local atlas", a]]);
  });
});

describe("a server the agent ignores", () => {
  const ctx = { command: "npx", args: ["-y", "ctx"] };
  const given = defs({ ctx: ALL });
  const adopted = () => {
    write(codexUser(), `[mcp_servers.ctx]\ncommand = "npx"\nargs = ["-y", "ctx"]\n`);
    const state = loadState();
    setOwned(state, mcpLocation("codex", codexUser()), { ctx: serverHash(ctx) });
    saveState(state);
  };
  const codexEntry = () => (parse(read(codexUser())) as { mcp_servers: Record<string, unknown> }).mcp_servers.ctx;

  it.each([
    ["Codex entry enplace wrote into its region", "codex", () => run(given), "codex", codexUser, codexEntry],
    ["Codex entry adopted outside the region", "codex", adopted, "codex", codexUser, codexEntry],
    ["Pi entry enplace wrote", "pi", () => run(given), "json", piUser, () => json(piUser()).mcpServers.ctx],
  ] as const)("%s is released and kept through a later write", async (_label, agent, seed, kind, file, entry) => {
    await seed();
    const { needsYou } = await run(`${defs({ datadog: ALL })}[agents.${agent}.mcp]\nignore = ["ctx"]\n`);
    expect(entry()).toEqual(ctx);
    expect(ownedAt(loadState(), mcpLocation(kind, file())).ctx).toBeUndefined();
    expect(needsYou.filter((n) => n.action.includes("ctx"))).toEqual([]);
    if (kind === "codex") expect(readCodexRegion(read(codexUser())).mcp).not.toContain("ctx");
  });
});

describe("a repo-scoped plan started inside a checkout", () => {
  it("does not plan Claude's user scope, so owned user servers are not removed", async () => {
    const dir = repo("app", "https://github.com/acme/app.git");
    const { policy } = parsePolicy(defs({ ctx: ALL }), []);
    const state = loadState();
    setOwned(state, mcpLocation("claude", null), { ctx: "h" });
    const before = process.cwd();
    process.chdir(dir);
    try {
      const plan = await planMcp(policy, device(), await renderScope(device(), dir), state, { getSecret: async () => null });
      expect(plan.actions.filter((a) => a.kind === "claude" && a.cwd === null)).toEqual([]);
    } finally {
      process.chdir(before);
    }
  });
});

describe("entries enplace did not write", () => {
  it("removes the ones the entries turn off, leaves undecided entries and off stubs, and turns a tracked file's own definition off in place", async () => {
    const app = repo("app", "https://github.com/acme/app");
    const team = repo("team", "https://github.com/acme/team");
    const token = { command: "datadog-mcp", env: { DATADOG_TOKEN: "tok-inline-123" } };
    write(join(app, ".pi/mcp-adapter.json"), JSON.stringify({ mcpServers: { ctx: { command: "npx" }, mine: { command: "mine" }, atlas: { disabled: true }, datadog: token } }));
    write(join(app, ".codex/config.toml"), '[mcp_servers.ctx]\ncommand = "npx"\n\n[mcp_servers.mine]\ncommand = "mine"\n');
    write(claudeJson(), JSON.stringify({ projects: { [app]: { mcpServers: { ctx: { command: "npx" }, mine: { command: "mine" } } } } }));
    write(join(team, ".pi/mcp-adapter.json"), JSON.stringify({ mcpServers: { ctx: { command: "npx" } } }));
    git(team, "add", ".pi/mcp-adapter.json");
    git(team, "commit", "-q", "-m", "team config");

    const { result, needsYou } = await run(defs());

    expect(json(join(app, ".pi/mcp-adapter.json")).mcpServers).toEqual({ mine: { command: "mine" }, atlas: { disabled: true }, datadog: token });
    expect(needsYou.filter((n) => n.reason_code === "cannot_enforce").map((n) => n.action)).toEqual([expect.stringMatching(/mcp:datadog with a credential/)]);
    expect(JSON.stringify(needsYou)).not.toContain("tok-inline");
    expect(parse(read(join(app, ".codex/config.toml")))).toEqual({ mcp_servers: { mine: { command: "mine" } } });
    expect(json(claudeJson()).projects[app].mcpServers).toEqual({ mine: { command: "mine" } });
    expect(json(join(team, ".pi/mcp-adapter.json")).mcpServers).toEqual({ ctx: { command: "npx", disabled: true } });
    expect(result.changed.filter((c) => c.operation === "mcp_remove").map((c) => c.item)).toEqual(["mcp:ctx", "mcp:ctx", "mcp:ctx"]);
  });
});
