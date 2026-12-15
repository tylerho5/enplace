import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "./helpers/render-scope.js";
import { runClaudeMcp } from "../src/agents/claude.js";
import { readCodexMcp } from "../src/agents/codex.js";
import type { NativeServer } from "../src/agents/mcpserver.js";
import { capture, toDef } from "../src/capture.js";
import type { Device } from "../src/device.js";
import type { RunOptions, Runner } from "../src/exec.js";
import { defineItem } from "../src/policy/edit.js";
import { parsePolicy } from "../src/policy/parse.js";
import type { McpDef } from "../src/policy/types.js";
import { applyMcp, planMcp } from "../src/render/mcp.js";
import { loadState } from "../src/state.js";
import { MCP_FORMATS } from "../src/surfaces.js";
import { tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let secrets: Record<string, string>;
let calls: { args: string[]; opts: RunOptions }[];

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  secrets = {};
  calls = [];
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
const claudeJson = () => join(home, ".claude.json");
const device = (): Device => ({ device: "t", repo: join(home, "lib"), searchRoots: [join(home, "code")], linkKind: "symlink" });

const fakeClaude: Runner = async (_cmd, args, opts = {}) => {
  calls.push({ args, opts });
  const doc = existsSync(claudeJson()) ? JSON.parse(read(claudeJson())) : {};
  const table = (doc.mcpServers ??= {});
  if (args[1] === "add-json") table[args[4]!] = JSON.parse(args[5]!);
  else delete table[args[4]!];
  write(claudeJson(), JSON.stringify(doc));
  return { status: 0, stdout: "", stderr: "" };
};

const policyFor = (name: string, def: McpDef) => defineItem("", `mcp:${name}`, def);

async function render(text: string) {
  const { policy, errors } = parsePolicy(text, []);
  expect(errors).toEqual([]);
  const state = loadState();
  const plan = await planMcp(policy, device(), await renderScope(device()), state, { getSecret: async (n) => secrets[n] ?? null });
  const result = await applyMcp(plan.actions, state, { run: fakeClaude });
  return { plan, needsYou: [...plan.needsYou, ...result.needsYou] };
}

const natives = (name: string): Record<string, NativeServer> => ({
  claude: JSON.parse(read(claudeJson())).mcpServers[name],
  pi: JSON.parse(read(join(home, ".pi/agent/mcp-adapter.json"))).mcpServers[name],
  codex: readCodexMcp(read(join(home, ".codex/config.toml")))[name]!,
  antigravity: JSON.parse(read(join(home, ".gemini/config/mcp_config.json"))).mcpServers[name],
});
const FORMAT = {
  claude: MCP_FORMATS.claude!, pi: MCP_FORMATS["pi-adapter"]!, codex: MCP_FORMATS["codex-toml"]!, antigravity: MCP_FORMATS["antigravity-json"]!,
};

const URL_ = "https://mcp.slack.com/mcp";
const full: McpDef = { url: URL_, oauth: { client_id: "160.889", callback_port: 3118, scopes: ["search:read", "chat:write"], client_secret: "SLACK_CLIENT_SECRET" } };

describe("OAuth render ↔ capture", () => {
  it.each([
    ["a full oauth table", full, {
      claude: { url: URL_, oauth: { client_id: "160.889", callback_port: 3118, scopes: ["search:read", "chat:write"] } },
      pi: full,
      codex: full,
      antigravity: { url: URL_, oauth: { client_id: "160.889", client_secret: "SLACK_CLIENT_SECRET" } },
    }],
    ["an empty oauth table", { url: URL_, oauth: {} }, {
      claude: { url: URL_ }, pi: { url: URL_, oauth: {} }, codex: { url: URL_ }, antigravity: { url: URL_ },
    }],
    ["a client id alone", { url: URL_, oauth: { client_id: "abc" } }, {
      claude: { url: URL_, oauth: { client_id: "abc" } }, pi: { url: URL_, oauth: { client_id: "abc" } }, codex: { url: URL_, oauth: { client_id: "abc" } },
      antigravity: { url: URL_, oauth: { client_id: "abc" } },
    }],
  ] as [string, McpDef, Record<"claude" | "pi" | "codex" | "antigravity", McpDef>][])("%s renders into each agent and captures back to what that agent can hold", async (_label, def, expected) => {
    secrets.SLACK_CLIENT_SECRET = "slack-secret-1";
    expect((await render(policyFor("slack", def))).needsYou).toEqual([]);
    const got = natives("slack");
    for (const agent of ["claude", "pi", "codex", "antigravity"] as const) {
      const mapped = toDef(got[agent]!, home, { format: FORMAT[agent], agent, server: "slack" });
      expect(mapped, agent).toEqual({ def: expected[agent], secrets: expected[agent].oauth?.client_secret ? [["SLACK_CLIENT_SECRET", "slack-secret-1"]] : [] });
    }
    if (def.oauth?.client_secret && process.platform !== "win32") {
      for (const f of [join(home, ".codex/config.toml"), join(home, ".pi/agent/mcp-adapter.json"), join(home, ".gemini/config/mcp_config.json")]) expect(statSync(f).mode & 0o077, f).toBe(0);
    }
  });

  it.each([
    ["claude", { type: "http", url: "https://mcp.asana.com/v2/mcp", oauth: { clientId: "1219420928009982", callbackPort: 8080 } },
      { url: "https://mcp.asana.com/v2/mcp", oauth: { client_id: "1219420928009982", callback_port: 8080 } }, []],
    ["pi", { command: "npx", args: ["-y", "chrome-devtools-mcp@1.9.0"], directTools: "search", excludeTools: ["lighthouse_audit", "performance_analyze_insight"] },
      { command: "npx", args: ["-y", "chrome-devtools-mcp@1.9.0"], native: { pi: { directTools: "search", excludeTools: ["lighthouse_audit", "performance_analyze_insight"] } } }, []],
    ["pi", { url: "https://mcp.notion.com/mcp", auth: "oauth", directTools: "search", includeTools: ["notion-search", "notion-fetch"], excludeTools: ["notion-query-data-sources"] },
      { url: "https://mcp.notion.com/mcp", oauth: {}, native: { pi: { directTools: "search", includeTools: ["notion-search", "notion-fetch"], excludeTools: ["notion-query-data-sources"] } } }, []],
    ["pi", { url: URL_, auth: "oauth", oauth: { clientId: "1601185624273.8899143856786", redirectUri: "http://localhost:3118/callback" }, directTools: "search", excludeTools: ["slack_create_canvas", "slack_update_canvas"] },
      { url: URL_, oauth: { client_id: "1601185624273.8899143856786", callback_port: 3118 }, native: { pi: { directTools: "search", excludeTools: ["slack_create_canvas", "slack_update_canvas"] } } }, []],
    ["pi", { url: URL_, auth: "oauth", oauth: { clientId: "160.889", clientSecret: "s3cr3t", redirectUri: "http://localhost:3118/callback", scope: "a b" } },
      { url: URL_, oauth: { client_id: "160.889", callback_port: 3118, scopes: ["a", "b"], client_secret: "SLACK_CLIENT_SECRET" } }, [["SLACK_CLIENT_SECRET", "s3cr3t"]]],
    ["codex", { url: URL_, scopes: ["a"], oauth: { client_id: "c", client_secret: "s3cr3t", callback_port: 3118, callback_url: "http://localhost:3118/callback" } },
      { url: URL_, oauth: { client_id: "c", callback_port: 3118, scopes: ["a"], client_secret: "SLACK_CLIENT_SECRET" } }, [["SLACK_CLIENT_SECRET", "s3cr3t"]]],
  ] as const)("a native %s entry captures and renders back to the same entry", async (agent, native, def, stored) => {
    const mapped = toDef(native as NativeServer, home, { format: FORMAT[agent], agent, server: "slack" });
    expect(mapped).toEqual({ def, secrets: stored });
    for (const [k, v] of stored) secrets[k] = v;
    await render(policyFor("slack", def as McpDef));
    expect(natives("slack")[agent]).toEqual(native);
  });

  it.each([
    ["claude", { url: URL_, oauth: { clientId: "x", authServerMetadataUrl: "https://a.example/.well-known" } }, /oauth\.authServerMetadataUrl/],
    ["pi", { url: URL_, auth: "oauth", oauth: { redirectUri: "http://127.0.0.1:3118/callback" } }, /oauth\.redirectUri/],
    ["pi", { url: URL_, auth: "oauth", oauth: { grantType: "client_credentials" } }, /oauth\.grantType/],
    ["pi", { url: URL_, auth: "bearer" }, /auth/],
    ["codex", { url: URL_, oauth: { callback_port: 3118, callback_url: "http://localhost:9999/callback" } }, /oauth\.callback_url/],
    ["codex", { url: URL_, oauth: { callback_url: "http://localhost:3118/callback" } }, /oauth\.callback_url/],
    ["claude", { command: "npx", oauth: { clientId: "x" } }, /command server/],
  ] as const)("a %s entry with OAuth settings enplace cannot store is refused", (agent, native, why) => {
    const mapped = toDef(native as NativeServer, home, { format: FORMAT[agent], agent, server: "x" });
    expect(mapped).toMatchObject({ code: "capture_unsupported", why: expect.stringMatching(why) });
  });

  it("capture moves a native client secret into the store under the policy's name", async () => {
    const text = `[mcp.slack]\nurl = "${URL_}"\noauth = { client_secret = "MY_SLACK" }\n`;
    write(join(home, ".pi/agent/mcp-adapter.json"), JSON.stringify({ mcpServers: { slack: { url: URL_, auth: "oauth", oauth: { clientSecret: "s3cr3t" } } } }));
    const out = await capture(device(), text, {
      state: loadState(), getSecret: async (n) => secrets[n] ?? null, setSecret: async (n, v) => { secrets[n] = v; },
    });
    expect(out.conflicts).toEqual([]);
    expect(secrets).toEqual({ MY_SLACK: "s3cr3t" });
    expect(out.text).not.toContain("s3cr3t");
  });
});

describe("native extras", () => {
  const notion: McpDef = { url: "https://mcp.notion.com/mcp", oauth: {}, native: { pi: { directTools: "search", excludeTools: ["notion-query-data-sources"] } } };

  it("defineItem writes each agent's table as a sub-table and rewrites it in place", () => {
    const text = defineItem("", "mcp:notion", notion);
    expect(text).toContain(`[mcp.notion.native.pi]
directTools = "search"
excludeTools = ["notion-query-data-sources"]`);
    expect(parsePolicy(text, []).policy.mcp.notion).toEqual(notion);
    const next: McpDef = { ...notion, native: { codex: { startup_timeout_sec: 20 } } };
    const again = defineItem(`${text}
[mcp.other]
url = "https://o.example/mcp"
`, "mcp:notion", next);
    expect(again).not.toContain("native.pi");
    expect(parsePolicy(again, []).policy.mcp).toEqual({ notion: next, other: { url: "https://o.example/mcp" } });
  });

  it.each([
    ["a common field", `[mcp.n.native.pi]
url = "https://x.example/mcp"
auth = "oauth"`, "mcp.n.native.pi", /auth, url are common fields/],
    ["a credential header", `[mcp.n.native.pi]
headers = { Authorization = "Bearer abc123" }`, "mcp.n.native.pi", /credential value/],
    ["an unknown agent", `[mcp.n.native.cursor]
directTools = "search"`, "mcp.n.native", /unknown agent "cursor"/],
    ["a value that is not a table", `[mcp.n]
native = { pi = "x" }`, "mcp.n.native", /table of agent tables/],
  ])("the policy refuses a native table with %s", (_label, table, location, message) => {
    const { errors } = parsePolicy(`[mcp.n]
url = "https://n.example/mcp"
${table.startsWith("[mcp.n]") ? table.slice(8) : table}
`, []);
    expect(errors.map((e) => [e.location, e.message])).toEqual([[location, expect.stringMatching(message)]]);
  });

  it.each([
    ["pi", { url: URL_, headers: { Authorization: "Bearer abc123" } }, "capture_secret_inline"],
    ["pi", { url: URL_, bearerToken: "abc123" }, "capture_secret_inline"],
    ["pi", { url: URL_, directTools: null }, "capture_unsupported"],
    ["claude", { type: "http", url: URL_, auth: "oauth" }, "capture_unsupported"],
  ] as const)("a %s entry whose extra keys cannot be stored is refused", (agent, native, code) => {
    const mapped = toDef(native as NativeServer, home, { format: FORMAT[agent], agent, server: "x" });
    expect(mapped).toMatchObject({ code });
    expect(JSON.stringify(mapped)).not.toContain("abc123");
  });

  it("an owned entry whose native extra changed is reported as drift in native", async () => {
    const text = policyFor("notion", notion);
    await render(text);
    const file = join(home, ".pi/agent/mcp-adapter.json");
    const doc = JSON.parse(read(file));
    doc.mcpServers.notion.excludeTools = [];
    write(file, JSON.stringify(doc));
    const out = await capture(device(), text, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });
    expect(out.conflicts).toEqual([expect.objectContaining({
      reason_code: "managed_field_changed", item: "mcp:notion", agent: "pi", field: "native", harness_value: '{"directTools":"search","excludeTools":[]}',
    })]);
  });
});

describe("Claude client secret", () => {
  it("add-json carries --client-secret and passes the value only through MCP_CLIENT_SECRET", async () => {
    const run: Runner = async (_cmd, args, opts = {}) => (calls.push({ args, opts }), { status: 0, stdout: "", stderr: "" });
    const desired = { slack: { type: "http", url: URL_ }, plain: { type: "http", url: "https://x.example/mcp" } };
    await runClaudeMcp(run, { scope: "user", cwd: null, desired, set: ["slack", "plain"], remove: [], present: [], clientSecrets: { slack: "s3cr3t" } });
    expect(calls.map((c) => c.args)).toEqual([
      ["mcp", "add-json", "-s", "user", "slack", JSON.stringify(desired.slack), "--client-secret"],
      ["mcp", "add-json", "-s", "user", "plain", JSON.stringify(desired.plain)],
    ]);
    expect(calls[0]!.opts.env?.MCP_CLIENT_SECRET).toBe("s3cr3t");
    expect(calls[1]!.opts.env).toBeUndefined();
  });

  it("an entry Claude added with its secret stays in sync although the entry never shows the secret", async () => {
    secrets.SLACK_CLIENT_SECRET = "slack-secret-1";
    await render(policyFor("slack", full));
    expect(calls.map((c) => c.args[1])).toEqual(["add-json"]);
    calls = [];
    const again = await render(policyFor("slack", full));
    expect(calls).toEqual([]);
    expect(again.plan.unchanged.some((u) => u.reason_code === "in_sync" && u.items.includes("mcp:slack"))).toBe(true);
  });

  it("waits for a missing client secret instead of adding the server without it", async () => {
    const { plan, needsYou } = await render(policyFor("slack", full));
    expect(calls).toEqual([]);
    expect(needsYou.map((n) => n.reason_code)).toEqual(["credential_missing"]);
    expect(plan.unchanged).toContainEqual(expect.objectContaining({ items: ["mcp:slack"], reason_code: "credential_missing" }));
  });
});

describe("oauth in the policy", () => {
  it("defineItem writes the oauth table inline and it parses back", () => {
    const text = defineItem("", "mcp:slack", full);
    expect(text).toContain(`oauth = { client_id = "160.889", callback_port = 3118, scopes = ["search:read", "chat:write"], client_secret = "SLACK_CLIENT_SECRET" }`);
    const { policy, errors } = parsePolicy(text, []);
    expect([errors, policy.mcp.slack]).toEqual([[], full]);
    const hand = `[mcp.slack]\nurl = "${URL_}"\n\n[mcp.slack.oauth]\nclient_id = "old"\n`;
    expect(parsePolicy(defineItem(hand, "mcp:slack", full), []).policy.mcp.slack).toEqual(full);
  });

  it.each([
    ["a secret value", `url = "${URL_}"\noauth = { client_secret = "xoxb-123-abc" }`, /client_secret must be the name/],
    ["an unknown field", `url = "${URL_}"\noauth = { client_id = "x", redirect_uri = "y" }`, /unknown key redirect_uri/],
    ["a bad port", `url = "${URL_}"\noauth = { callback_port = "3118" }`, /callback_port must be a port number/],
    ["a command server", `command = "npx"\noauth = {}`, /oauth applies only to url servers/],
  ])("refuses %s", (_label, body, message) => {
    const { errors } = parsePolicy(`[mcp.slack]\n${body}\n`, []);
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(message)]);
  });
});
