import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capture, toDef } from "../src/capture.js";
import type { Device } from "../src/device.js";
import { findSecret } from "../src/commands/secret.js";
import { importMachine } from "../src/importer.js";
import { parsePolicy } from "../src/policy/parse.js";
import { loadState } from "../src/state.js";
import { tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
    PI_CODING_AGENT_DIR: join(home, ".pi/agent"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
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
const piUser = () => join(home, ".pi/agent/mcp-adapter.json");
const device = (): Device => ({ device: "t", repo: join(home, "lib"), searchRoots: [join(home, "code")], linkKind: "symlink" });
const BASE = "# policy\n";

const CASES = [
  ["a query token in a positional url", { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp?api_key=TOKEN123"] }, "TOKEN123"],
  ["userinfo in a positional url", { command: "npx", args: ["-y", "mcp-remote", "https://user:pass@mcp.example.com/mcp"] }, "pass"],
  ["an absolute Authorization header", { command: "npx", args: ["-y", "srv", "--header", "Authorization: Bearer TOKEN123"] }, "TOKEN123"],
  ["a short -H Authorization header", { command: "npx", args: ["-y", "srv", "-H", "Authorization: Bearer TOKEN123"] }, "TOKEN123"],
  ["a --header= form", { command: "npx", args: ["-y", "srv", "--header=Authorization: Bearer TOKEN123"] }, "TOKEN123"],
  ["a Cookie header", { command: "npx", args: ["-y", "srv", "--header", "Cookie: session=TOKEN123"] }, "TOKEN123"],
  ["an api-key header", { command: "npx", args: ["-y", "srv", "--header", "X-Api-Key: TOKEN123"] }, "TOKEN123"],
] as const;

async function runCapture(text: string) {
  return capture(device(), text, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });
}

describe("C1 credentials in MCP args", () => {
  it.each(CASES)("capture refuses %s", async (_label, server, secret) => {
    write(piUser(), JSON.stringify({ mcpServers: { remote: server } }));
    const out = await runCapture(BASE);
    expect([out.text, out.changes]).toEqual([BASE, []]);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(JSON.stringify(out.needsYou)).not.toContain(secret);
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  it.each(CASES)("import refuses %s", async (_label, server, secret) => {
    write(piUser(), JSON.stringify({ mcpServers: { remote: server } }));
    const r = await importMachine(device());
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(r.policyText).not.toContain("mcp:remote");
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it.each(CASES)("parse rejects a hand-edited policy with %s", async (_label, server) => {
    const args = ([...((server as unknown as { args: readonly string[] }).args)] as string[]).map((a) => JSON.stringify(a)).join(", ");
    const text = `${BASE}[mcp.remote]\ncommand = "npx"\nargs = [${args}]\n`;
    const { errors } = parsePolicy(text, []);
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/credential/)]);
  });

  it.each([
    ["a scoped package install", { command: "npx", args: ["-y", "@scope/server"] }],
    ["a plain remote url", { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp"] }],
    ["a header name that is not sensitive", { command: "npx", args: ["-y", "srv", "--header", "X-Trace: on"] }],
  ])("still accepts %s", async (_label, server) => {
    expect("def" in toDef(server as unknown as Record<string, string>, home)).toBe(true);
  });
});

const FAKE_TOKEN = "ghp_FAKEFAKEFAKEFAKEFAKEFAKE0123456789";

// Each row is a server definition and the secret it carries (null when the definition is clean and must be captured).
const GAPS: [string, Record<string, unknown>, string | null][] = [
  ["an env assignment in the command", { command: "API_KEY=sk123 srv" }, "sk123"],
  ["a quoted env assignment in the command", { command: "env 'GITHUB_TOKEN=abc123' srv" }, "abc123"],
  ["a flag in the command", { command: "srv --token abc123" }, "abc123"],
  ["a flag in a shell string arg", { command: "sh", args: ["-c", `server --token ${FAKE_TOKEN}`] }, FAKE_TOKEN],
  ["an env assignment in a shell string arg", { command: "sh", args: ["-c", "API_KEY=abc123 server"] }, "abc123"],
  ["a --pat flag", { command: "npx", args: ["srv", "--pat", FAKE_TOKEN] }, FAKE_TOKEN],
  ["a --bearer flag", { command: "npx", args: ["srv", "--bearer", "abc123"] }, "abc123"],
  ["a positional sk- key", { command: "npx", args: ["srv", "sk-live-FAKEFAKEFAKEFAKE0123"] }, "sk-live-FAKEFAKEFAKEFAKE0123"],
  ["a positional github token", { command: "npx", args: ["srv", FAKE_TOKEN] }, FAKE_TOKEN],
  ["a token attached to --header=", { command: "npx", args: ["srv", `--header=${FAKE_TOKEN}`] }, FAKE_TOKEN],
  ["a token attached to --headers=", { command: "npx", args: ["srv", `--headers=${FAKE_TOKEN}`] }, FAKE_TOKEN],
  ["a scheme and token attached to --header=", { command: "npx", args: ["srv", `--header=Bearer ${FAKE_TOKEN}`] }, FAKE_TOKEN],
  ["a double-quoted scheme and token attached to --header= in a shell string arg", { command: "sh", args: ["-c", `server --header="Bearer ${FAKE_TOKEN}"`] }, FAKE_TOKEN],
  ["a double-quoted scheme and token attached to --header= in the command", { command: `srv --header="Bearer ${FAKE_TOKEN}"` }, FAKE_TOKEN],
  ["a single-quoted Authorization header attached to --header= in a shell string arg", { command: "sh", args: ["-c", "server --header='Authorization: Bearer abc123'"] }, "abc123"],
  ["a single-quoted Authorization header attached to --header= in the command", { command: "srv --header='Authorization: Bearer abc123'" }, "abc123"],
  ["a shell string attached to a flag", { command: "npx", args: ["srv", "--exec=server --token abc123"] }, "abc123"],
  ["a flag inside a JSON config arg", { command: "npx", args: ["srv", "--config", '{"command":"server --token abc123"}'] }, "abc123"],
  ["a flag in a quoted string attached to sh -c", { command: "sh", args: ["-c", 'sh -c"server --token abc123"'] }, "abc123"],
  ["a native bearer field", { command: "npx", args: ["srv"], bearer: "abc123" }, "abc123"],
  ["a url path that starts with a token prefix", { command: "npx", args: ["mcp-remote", `https://mcp.example.com/sse/${FAKE_TOKEN}`] }, FAKE_TOKEN],
  ["a url path of 32 hex characters", { command: "npx", args: ["mcp-remote", "https://mcp.example.com/sse/0123456789abcdef0123456789abcdef"] }, "0123456789abcdef0123456789abcdef"],
  ["a url path of 20+ letters and digits", { command: "npx", args: ["mcp-remote", "https://mcp.example.com/sse/abcdefghij0123456789xyz"] }, "abcdefghij0123456789xyz"],
  ["a url path of 32+ digits only", { command: "npx", args: ["mcp-remote", "https://mcp.example.com/sse/01234567890123456789012345678901"] }, "01234567890123456789012345678901"],
  ["a url path with a token prefix and a letters-only body", { command: "npx", args: ["mcp-remote", "https://mcp.example.com/sse/sk-abcdefghijklmnopqrstuvwx"] }, "sk-abcdefghijklmnopqrstuvwx"],
  ["a letters-only url path", { command: "npx", args: ["mcp-remote", "https://mcp.example.com/sse/abcdefghijklmnopqrstuvwxyz"] }, null],
  ["a 16-character hex url path", { command: "npx", args: ["mcp-remote", "https://mcp.example.com/sse/0123456789abcdef"] }, null],
  ["a plain port flag", { command: "srv", args: ["--port", "8080"] }, null],
  ["an ordinary header attached to --header=", { command: "npx", args: ["srv", "--header=X-Trace: on"] }, null],
  ["an ordinary quoted header attached to --header= in a shell string arg", { command: "sh", args: ["-c", "server --header=\"X-Trace: on\""] }, null],
  ["an ordinary quoted header attached to --header= in the command", { command: "srv --header=\"X-Trace: on\"" }, null],
  ["a shell string without a secret", { command: "sh", args: ["-c", "server --port 8080"] }, null],
  ["a package name with a token-like prefix", { command: "npx", args: ["-y", "sk-learn-mcp"] }, null],
  ["a command line with a plain flag", { command: "srv --port 8080" }, null],
  ["a quoted windows command path with spaces", { command: "\"C:\\Program Files\\Example Tools\\srv.exe\" --port 8080" }, null],
];
const LEAKY = GAPS.filter((g): g is [string, Record<string, unknown>, string] => g[2] !== null);
const CLEAN = GAPS.filter((g) => g[2] === null);

describe("C1 credentials the classifier used to miss", () => {
  it.each(LEAKY)("capture refuses %s", async (_label, server, secret) => {
    write(piUser(), JSON.stringify({ mcpServers: { remote: server } }));
    const out = await runCapture(BASE);
    expect([out.text, out.changes]).toEqual([BASE, []]);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  it.each(LEAKY)("import refuses %s", async (_label, server, secret) => {
    write(piUser(), JSON.stringify({ mcpServers: { remote: server } }));
    const r = await importMachine(device());
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(r.policyText).not.toContain("mcp:remote");
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it.each(CLEAN)("capture keeps %s", async (_label, server) => {
    write(piUser(), JSON.stringify({ mcpServers: { remote: server } }));
    const out = await runCapture(BASE);
    expect(out.needsYou).toEqual([]);
    expect(out.text).toContain("[mcp.remote]");
  });

  it.each(LEAKY.filter(([, s]) => !("bearer" in s)))("parse rejects a hand-edited policy with %s", (_label, server) => {
    const args = ((server.args ?? []) as string[]).map((a) => JSON.stringify(a)).join(", ");
    const command = server.command ? `command = ${JSON.stringify(server.command)}\n` : "";
    const { errors } = parsePolicy(`${BASE}[mcp.remote]\n${command}args = [${args}]\n`, []);
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/credential/)]);
  });

  it("does not read a windows command path with spaces as a credential", async () => {
    const command = "C:\\Program Files\\Example Tools\\srv.exe";
    write(piUser(), JSON.stringify({ mcpServers: { remote: { command } } }));
    const out = await runCapture(BASE);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["capture_absolute_path"]);
    const { errors } = parsePolicy(`${BASE}[mcp.remote]\ncommand = ${JSON.stringify(command)}\n`, []);
    expect(errors.map((e) => e.message).join("\n")).not.toMatch(/credential/);
  });

  it("names the command field when a hand-edited policy carries a secret there", () => {
    expect(findSecret(`${BASE}[mcp.remote]\ncommand = "API_KEY=sk123 srv"\n`)).toMatchObject({ name: "remote", field: "command" });
  });
});
