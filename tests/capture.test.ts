import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capture, toDef, type CaptureOptions } from "../src/capture.js";
import type { Device } from "../src/device.js";
import type { Runner } from "../src/exec.js";
import { parsePolicy } from "../src/policy/parse.js";
import { SecretLocked, UNLOCK_ADVICE } from "../src/secrets.js";
import { everywhere } from "../src/policy/reach.js";
import { visible } from "../src/policy/resolve.js";
import { applyMcp, planMcp } from "../src/render/mcp.js";
import { loadState, saveState, stateFile } from "../src/state.js";
import { ownedAt, removedAt, setOwned, setRemoved } from "../src/surfaces.js";
import { git, tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let secrets: Record<string, string>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
    PI_CODING_AGENT_DIR: join(home, ".pi/agent"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  secrets = {};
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
const claudeJson = () => join(home, ".claude/.claude.json");
const piUser = () => join(home, ".pi/agent/mcp-adapter.json");
const codexUser = () => join(home, ".codex/config.toml");
const device = (): Device => ({ device: "t", repo: join(home, "lib"), searchRoots: [join(home, "code")], linkKind: "symlink" });
const DECK = "github.com/friend/side-project";

function repo(name: string, remote: string): string {
  const dir = join(home, "code", name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", remote);
  return dir;
}

const fakeClaude: Runner = async (_cmd, args, opts = {}) => {
  const doc = existsSync(claudeJson()) ? JSON.parse(read(claudeJson())) : {};
  const [, verb, , scope] = args;
  const table = scope === "user" ? (doc.mcpServers ??= {}) : (((doc.projects ??= {})[opts.cwd!] ??= {}).mcpServers ??= {});
  if (verb === "add-json") table[args[4]!] = JSON.parse(args[5]!);
  else delete table[args[4]!];
  write(claudeJson(), JSON.stringify(doc, null, 2));
  return { status: 0, stdout: "", stderr: "" };
};

async function render(text: string, dev = device()) {
  const { policy } = parsePolicy(text, []);
  const state = loadState();
  const plan = await planMcp(policy, dev, "all", state, { getSecret: async (n) => secrets[n] ?? null });
  const result = await applyMcp(plan.actions, state, { run: fakeClaude });
  return [...plan.needsYou, ...result.needsYou];
}

async function run(text: string, opts: Partial<CaptureOptions> = {}) {
  const state = loadState();
  const out = await capture(device(), text, {
    state,
    getSecret: async (n) => secrets[n] ?? null,
    setSecret: async (n, v) => { secrets[n] = v; },
    ...opts,
  });
  saveState(state);
  const parsed = parsePolicy(out.text, []);
  expect(parsed.errors).toEqual([]);
  return { ...out, policy: parsed.policy, state };
}

const BASE = `[mcp.ctx]
command = "npx"
args = ["-y", "ctx"]
`;
// The same server, defined and off for every agent.
const CTX_OFF = `${BASE}agents = []\n`;
const EXA = `[mcp.exa]\nurl = "https://mcp.exa.ai/mcp"\nrepos = ["${DECK}"]\n`;
const AGENTS = ["claude", "pi", "codex"];

describe("capture", () => {
  it("pi mcp add notion (user) → define + give → everywhere", async () => {
    write(piUser(), `{"mcpServers": {"notion": {"command": "npx", "args": ["-y", "@notionhq/notion-mcp-server"]}}}`);
    const out = await run(CTX_OFF);
    expect(out.text).toContain(`[mcp.notion]\ncommand = "npx"\nargs = ["-y", "@notionhq/notion-mcp-server"]`);
    expect(out.policy.reach["mcp:notion"]).toEqual(everywhere());
    for (const a of AGENTS) expect(visible(out.policy, "mcp:notion", a, null)).toBe(true);
    expect(out.changes.map((c) => [c.operation, c.summary])).toEqual([
      ["capture", "Defined mcp:notion in enplace.toml from Pi’s config, reaching every agent everywhere"],
    ]);
    expect(out.effects).toEqual([
      { item: "mcp:notion", agent: "pi", scope: "user", layer: "policy", before: "unselected", after: "given", state: "applied" },
    ]);
    expect(out.conflicts).toEqual([]);
    expect(out.needsYou).toEqual([]);

    const before = read(piUser());
    expect(await render(out.text)).toEqual([]);
    expect(read(piUser())).toBe(before);
    expect(JSON.parse(read(claudeJson())).mcpServers.notion).toEqual({ type: "stdio", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"] });
    const again = await run(out.text);
    expect([again.text, again.changes]).toEqual([out.text, []]);
  });

  it("claude mcp remove exa in side-project stays in that checkout on this device", async () => {
    const deck = repo("side-project", "git@github.com:friend/side-project.git");
    const text = EXA + BASE;
    await render(text);
    const doc = JSON.parse(read(claudeJson()));
    delete doc.projects[deck].mcpServers.exa;
    write(claudeJson(), JSON.stringify(doc));

    const out = await run(text);
    expect(out.text).toBe(text);
    expect(out.effects).toEqual([
      { item: "mcp:exa", agent: "claude", scope: `repo:${DECK}`, layer: "config", before: "enabled", after: "removed here", state: "applied" },
    ]);
    // Antigravity has no per-repo server file, so a server on only in side-project is reported for it.
    expect((await render(out.text)).filter((n) => !["codex_untrusted", "pi_untrusted"].includes(n.reason_code)).map((n) => [n.reason_code, n.agent]))
      .toEqual([["cannot_enforce", "antigravity"]]);
    expect(JSON.parse(read(claudeJson())).projects[deck].mcpServers).toEqual({});
  });

  it("a checkout this run does not discover keeps the entries enplace wrote there", async () => {
    const deck = repo("side-project", "git@github.com:friend/side-project.git");
    const text = EXA + BASE;
    await render(text);
    const before = JSON.parse(read(claudeJson())).projects[deck].mcpServers;
    expect(Object.keys(before)).toEqual(["exa"]);
    await render(text, { ...device(), searchRoots: [] });
    expect(JSON.parse(read(claudeJson())).projects[deck].mcpServers).toEqual(before);
  });

  it.each([
    ["no stored credential", null, ["capture_blocked"]],
    ["the same stored credential", "tok-9", ["capture_blocked"]],
    ["a different stored credential", "tok-1", ["secret_conflict", "capture_blocked"]],
  ])("add respects an existing entry (Datadog added via Claude stays Pi-only), %s", async (_label, have, codes) => {
    if (have) secrets.DATADOG_TOKEN = have;
    const deck = repo("side-project", "git@github.com:friend/side-project.git");
    const text = `[mcp.datadog]\ncommand = "{home}/.local/bin/node"\nargs = ["{home}/code/datadog-mcp/index.js"]\nenv = ["DATADOG_TOKEN"]\nagents = ["pi"]\nrepos = ["${DECK}"]\n` +
      EXA + CTX_OFF;
    write(claudeJson(), JSON.stringify({ projects: { [deck]: { mcpServers: { datadog: {
      type: "stdio", command: `${home}/.local/bin/node`, args: [`${home}/code/datadog-mcp/index.js`], env: { DATADOG_TOKEN: "tok-9" },
    } } } } }));
    const out = await run(text);
    expect(out.text).toBe(text);
    expect(AGENTS.map((a) => visible(out.policy, "mcp:datadog", a, DECK))).toEqual([false, true, false]);
    expect(secrets).toEqual({ DATADOG_TOKEN: have ?? "tok-9" });
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(codes);
    expect(out.needsYou.every((n) => n.action.includes("mcp:datadog"))).toBe(true);
    expect(JSON.stringify(out.needsYou)).not.toMatch(/tok-/);
    expect(Object.keys(out.state.hashes).some((k) => k.endsWith("#datadog"))).toBe(true);
  });

  it.each([
    ["unowned entry, different definition", "definition_conflict", false],
    ["owned entry edited by hand", "managed_field_changed", true],
  ])("%s → conflict, policy version kept", async (_label, code, owned) => {
    const text = `${BASE}agents = ["pi"]\n`;
    if (owned) await render(text);
    write(piUser(), `{"mcpServers": {"ctx": {"command": "node", "args": ["-y", "ctx"]}}}`);
    const stateBefore = JSON.stringify(loadState().hashes);
    const out = await run(text);
    expect(out.text).toBe(text);
    expect(out.changes).toEqual([]);
    expect(out.conflicts).toEqual([expect.objectContaining({
      reason_code: code, item: "mcp:ctx", agent: "pi", scope: "user", field: "command", policy_value: "npx", harness_value: "node",
    })]);
    expect(JSON.stringify(out.state.hashes)).toBe(stateBefore);
  });

  it("redacts credentials in a normalized URL in conflict output", async () => {
    const text = `[mcp.remote]\nurl = "https://example.com/clean"\n` + BASE;
    write(piUser(), JSON.stringify({ mcpServers: { remote: { url: "https:example.com/clean#access_token=hunter2" } } }));
    const out = await run(text);
    expect(out.conflicts).toEqual([expect.objectContaining({
      reason_code: "definition_conflict", field: "url", harness_value: "[redacted]",
    })]);
    expect(JSON.stringify(out.conflicts)).not.toContain("hunter2");
  });

  it("literal secret in a native file → moved to secrets, name only in file", async () => {
    write(piUser(), JSON.stringify({ mcpServers: { linear: { command: "npx", args: ["-y", "linear-mcp"], env: { LINEAR_API_KEY: "lin_secret_123" } } } }));
    const out = await run(BASE);
    expect(out.policy.mcp.linear).toEqual({ command: "npx", args: ["-y", "linear-mcp"], env: ["LINEAR_API_KEY"] });
    expect(secrets).toEqual({ LINEAR_API_KEY: "lin_secret_123" });
    expect(out.text).not.toContain("lin_secret_123");
    expect(read(stateFile())).not.toContain("lin_secret_123");
  });

  it("a literal secret whose name a locked keychain holds is not captured, and the advice is to unlock", async () => {
    write(piUser(), JSON.stringify({ mcpServers: { linear: { command: "npx", args: ["-y", "linear-mcp"], env: { LINEAR_API_KEY: "lin_secret_123" } } } }));
    const out = await run(BASE, { getSecret: async (n) => { throw new SecretLocked(n, "the macOS keychain"); } });
    expect(out.policy.mcp.linear).toBeUndefined();
    expect(secrets).toEqual({});
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["credential_unreadable"]);
    expect(out.needsYou[0]!.action).toContain(UNLOCK_ADVICE);
  });

  it.each([
    ["a token in the url", { url: "https://x.example/mcp?api_key=abc123" }, "capture_secret_inline"],
    ["any query string in the url", { url: "https://x.example/mcp?sig=abc123" }, "capture_secret_inline"],
    ["an opaque token in the url path", { url: "https://x.example/mcp/abc123def456ghi789jkl0/sse" }, "capture_secret_inline"],
    ["a token flag after a non-URL url", { url: "not a url", args: ["--token=abc123"] }, "capture_secret_inline"],
    ["a token flag in args", { command: "npx", args: ["srv", "--auth-token", "abc123"] }, "capture_secret_inline"],
    ["an absolute path outside home", { command: "/opt/tools/srv" }, "capture_absolute_path"],
    ["an absolute path inside a flag", { command: "srv", args: ["--config=/opt/tools/c.json"] }, "capture_absolute_path"],
    ["a credential header", { url: "https://x.example/mcp", headers: { Authorization: "Bearer abc123" } }, "capture_secret_inline"],
  ])("an entry with %s is not captured", async (_label, server, code) => {
    write(piUser(), JSON.stringify({ mcpServers: { odd: server } }));
    const out = await run(BASE);
    expect([out.text, out.changes, secrets]).toEqual([BASE, [], {}]);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual([code]);
    expect(JSON.stringify(out.needsYou)).not.toContain("abc123");
  });

  it.each([
    ["a command relative to the agent's folder", `command = "./App.app/srv"\nargs = ["mcp"]`, "", ["capture_relative_path"], [false, false, false]],
    ["a command in a parent folder", `command = "../srv"`, "", ["capture_relative_path"], [false, false, false]],
    ["a native cwd", `command = "node"\nargs = ["srv.js"]\ncwd = "."`, "", ["capture_relative_path"], [false, false, false]],
    ["enabled = false", `command = "npx"\nargs = ["-y", "app"]\nenabled = false`, "", [], [false, false, true]],
    ["a plain npx command", `command = "npx"\nargs = ["-y", "app"]`, "", [], [true, true, true]],
    ["a name the policy ignores", `command = "/Applications/Codex.app/srv"`, `[agents.codex.mcp]\nignore = ["app"]\n\n`, [], [false, false, false]],
  ])("codex entry with %s", async (_label, entry, prefix, codes, seen) => {
    write(codexUser(), `[mcp_servers.app]\n${entry}\n`);
    const out = await run(prefix + BASE);
    expect([out.needsYou.map((n) => n.reason_code), AGENTS.map((a) => visible(out.policy, "mcp:app", a, null))]).toEqual([codes, seen]);
  });

  it.each([
    ["searchKeywords", { searchKeywords: { search_messages: ["datadog", "search"] } }, false],
    ["apiKey", { apiKey: "abc123" }, true],
  ])("a native %s key is a credential", (_label, native, refused) => {
    const out = toDef({ command: "node", args: ["srv.js"], ...native }, "/h", { agent: "pi" });
    expect("code" in out && out.code === "capture_secret_inline").toBe(refused);
  });

  it("maps a home path inside a flag to {home}", () => {
    expect(toDef({ command: "srv", args: ["--root=/h/x/y", "/c"] }, "/h")).toMatchObject({ def: { args: ["--root={home}/x/y", "/c"] } });
  });

  it("a repo-scope add reaches that repo by its full identity", async () => {
    const dir = repo("other", "git@github.com:o/other.git");
    write(join(dir, ".pi/mcp-adapter.json"), `{"mcpServers": {"notion": {"command": "npx"}}}`);
    const out = await run(BASE);
    expect(out.policy.reach["mcp:notion"]).toEqual({ on: false, rects: [{ agents: { kind: "all", written: "omitted" }, repos: { kind: "list", items: ["github.com/o/other"] } }] });
  });

  const dropJson = (f: string) => {
    const doc = JSON.parse(read(f));
    delete doc.mcpServers.ctx;
    write(f, JSON.stringify(doc));
  };
  it.each([
    ["claude", claudeJson, dropJson],
    ["codex", codexUser, (f: string) => write(f, read(f).replace(/\[mcp_servers\.ctx\]\n(?:[^[#\n].*\n)*/, ""))],
    ["pi", piUser, dropJson],
  ] as const)("a %s removal stays on this device and a re-add brings it back", async (agent, file, drop) => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    const text = BASE;
    await render(text);
    const entry = read(file());
    drop(file());
    const removed = await run(text);
    expect(removed.text).toBe(text);
    expect(removed.needsYou).toEqual([expect.objectContaining({ reason_code: "removed_locally", agent })]);
    const left = read(file());
    await render(text);
    expect(read(file())).toBe(left);

    write(file(), entry);
    const out = await run(text);
    expect([out.text, out.needsYou]).toEqual([text, []]);
    expect(Object.keys(out.state.keys).filter((k) => k.startsWith("mcpremoved:"))).toEqual([]);
  });

  it("a later deny ends a removal record, so giving the server again brings it back", async () => {
    const text = BASE;
    await render(text);
    write(piUser(), `{"mcpServers": {}}`);
    await run(text);
    await run(`${text}agents = { except = ["pi"] }\n`);
    await render(text);
    expect(JSON.parse(read(piUser())).mcpServers.ctx).toEqual({ command: "npx", args: ["-y", "ctx"] });
  });

  it("forgets the state of a project file whose checkout is gone", async () => {
    const loc = `codex:${join(home, "gone/.codex/config.toml")}`;
    const state = loadState();
    setOwned(state, loc, { ctx: "h" });
    setRemoved(state, loc, ["exa"]);
    saveState(state);
    const after = loadState();
    await planMcp(parsePolicy(BASE, []).policy, device(), "all", after, { getSecret: async () => null });
    expect([ownedAt(after, loc), removedAt(after, loc)]).toEqual([{}, []]);
  });

  it("entries enplace rendered itself are ignored, formatting-only edits included", async () => {
    const deck = repo("side-project", "git@github.com:friend/side-project.git");
    const text = `${BASE}\n${EXA}`;
    await render(text);
    write(piUser(), `{"mcpServers":{"ctx":{"args":["-y","ctx"],\n "command":"npx"}}}`);
    expect(existsSync(join(deck, ".pi/mcp-adapter.json"))).toBe(true);
    const out = await run(text);
    expect([out.text, out.changes, out.conflicts, out.needsYou]).toEqual([text, [], [], []]);
  });

  it("~/.claude.json noise outside watched keys is ignored", async () => {
    const deck = repo("side-project", "git@github.com:friend/side-project.git");
    write(claudeJson(), JSON.stringify({
      numStartups: 41, oauthAccount: { email: "x" }, tipsHistory: { a: 1 },
      projects: {
        [deck]: { allowedTools: ["Bash"], history: [{ display: "hi" }], mcpServers: {} },
        "/somewhere/not-a-checkout": { mcpServers: { stray: { type: "stdio", command: "x" } } },
      },
    }));
    const out = await run(BASE);
    expect([out.text, out.changes, out.conflicts, out.needsYou]).toEqual([BASE, [], [], []]);
  });

  it.each([
    ["outside", `model = "m"\n\n[mcp_servers.notion]\ncommand = "npx"\nargs = ["-y", "notion"]\n`],
    ["inside", null],
  ])("codex mcp add %s the enplace region is adopted in place; render keeps one copy and can still write", async (_label, initial) => {
    const text = BASE;
    if (initial) write(codexUser(), initial);
    else {
      await render(text);
      write(codexUser(), read(codexUser()).replace(/^# enplace managed region end/m, '\n[mcp_servers.notion]\ncommand = "npx"\nargs = ["-y", "notion"]\n# enplace managed region end'));
    }
    const out = await run(initial ? BASE : text);
    expect(out.changes.map((c) => c.summary)).toContain("Defined mcp:notion in enplace.toml from Codex’s config, reaching every agent everywhere");
    const more = `${out.text}\n[mcp.extra]\ncommand = "x"\n`;
    expect(await render(more)).toEqual([]);
    const after = read(codexUser());
    expect(after.match(/\[mcp_servers\.notion\]/g)).toHaveLength(1);
    expect(after).toContain("[mcp_servers.extra]");
    expect((await run(more)).changes).toEqual([]);
  });

  it.each([["LF", "\n"], ["CRLF", "\r\n"]])("plugin tables codex adds inside the region move above it (%s)", async (_label, eol) => {
    const text = BASE;
    await render(text);
    const written = read(codexUser()).replace(/\r?\n/g, eol);
    const tables = `[marketplaces.x]\nsource = "a/b"\n\n[plugins."y@x"]\nenabled = true\n`.replace(/\n/g, eol);
    const end = `# enplace managed region end${eol}`;
    write(codexUser(), written.replace(end, `${eol}${tables}${end}`));
    const out = await run(text, { repairCodexRegion: true });
    expect(out.changes.map((c) => c.operation)).toEqual(["codex_region_repaired"]);
    expect(read(codexUser())).toBe(tables + written);
    expect((await run(text, { repairCodexRegion: true })).changes).toEqual([]);
    expect(await render(text)).toEqual([]);
  });

  it("refuses the whole capture when the policy does not parse", async () => {
    write(piUser(), `{"mcpServers": {"notion": {"command": "npx"}}}`);
    const bad = `${BASE}\n[mcp.notion]\ncommand = "npx"\nrepos = ["nowhere"]\n`;
    const state = loadState();
    const out = await capture(device(), bad, { state, setSecret: async () => {} });
    expect([out.text, out.changes, out.refused]).toEqual([bad, [], true]);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["policy_invalid"]);
  });
});
