import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import { capture } from "../../src/capture.js";
import type { Device } from "../../src/device.js";
import type { Runner } from "../../src/exec.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { applyMcp, planMcp } from "../../src/render/mcp.js";
import { loadState, type State } from "../../src/state.js";
import { pendingAddAt, removedAt } from "../../src/surfaces.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  mkdirSync(join(home, "code"), { recursive: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const claudeJson = () => join(home, ".claude.json");
const read = (p: string) => readFileSync(p, "utf8");
const json = (p: string) => JSON.parse(read(p)) as { mcpServers?: Record<string, unknown> };

const device = (): Device => ({ device: "t", repo: join(home, "lib"), searchRoots: [join(home, "code")], linkKind: "symlink" });

const server = (name: string, args: string[]) => `[mcp.${name}]
command = "npx"
args    = ${JSON.stringify(args)}
`;
const policy = (args: string[]) => server("ctx", args);

interface Mode {
  failAdd?: boolean;
  throwAdd?: boolean;
  missingAdd?: boolean;
  failRemove?: boolean;
  // remove deletes the entry from ~/.claude.json before failing or throwing
  removeAfterWrite?: "fail" | "throw";
  // limits the failures above to one server
  only?: string;
  throwOn?: { verb: "remove" | "add-json"; name: string };
}

const timeout = () => Object.assign(new Error("Command failed: claude (killed after 30000ms)"), { killed: true, signal: "SIGTERM" });

function fakeClaude(given: Mode = {}): Runner {
  return async (cmd, args, opts = {}) => {
    expect(cmd).toBe("claude");
    expect(opts.cwd ?? null).toBe(null);
    const doc = existsSync(claudeJson()) ? json(claudeJson()) : {};
    const table = (doc.mcpServers ??= {});
    const [, verb] = args;
    if (given.throwOn?.verb === verb && given.throwOn?.name === args[4]) throw timeout();
    const mode = given.only === undefined || given.only === args[4] ? given : {};
    if (verb === "add-json") {
      if (mode.missingAdd) throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
      if (mode.failAdd) return { status: 1, stdout: "", stderr: "boom" };
      if (mode.throwAdd) throw timeout();
      table[args[4]!] = JSON.parse(args[5]!);
    } else {
      if (mode.failRemove) return { status: 1, stdout: "", stderr: "remove failed" };
      delete table[args[4]!];
      if (mode.removeAfterWrite) {
        writeFileSync(claudeJson(), JSON.stringify(doc, null, 2));
        if (mode.removeAfterWrite === "throw") throw timeout();
        return { status: 1, stdout: "", stderr: "remove failed after write" };
      }
    }
    writeFileSync(claudeJson(), JSON.stringify(doc, null, 2));
    return { status: 0, stdout: "", stderr: "" };
  };
}

const run = (args: string[], mode: Mode = {}, hold = false) => runPolicy(policy(args), mode, hold);

async function runPolicy(text: string, mode: Mode = {}, hold = false) {
  const { policy: p, errors } = parsePolicy(text, []);
  expect(errors).toEqual([]);
  const state = loadState();
  const plan = await planMcp(p, device(), await renderScope(device()), state, { getSecret: async () => null, hold });
  const res = await applyMcp(plan.actions, state, { run: fakeClaude(mode), hold });
  return { plan, res, state, needsYou: [...plan.needsYou, ...res.needsYou] };
}

const LOC = "claude:user";

describe("a failed Claude update", () => {
  it("retries its own failed add even when capture is held", async () => {
    await run(["-y", "ctx"]);
    await run(["-y", "ctx2"], { failAdd: true });
    await run(["-y", "ctx2"], {}, true);
    expect(json(claudeJson()).mcpServers!.ctx).toMatchObject({ args: ["-y", "ctx2"] });
    expect(pendingAddAt(loadState(), LOC)).toEqual([]);
  });

  it("a returned entry clears its old marker even if the next remove fails", async () => {
    await run(["-y", "ctx"]);
    await run(["-y", "ctx2"], { failAdd: true });
    writeFileSync(claudeJson(), JSON.stringify({ mcpServers: { ctx: { type: "stdio", command: "npx", args: ["-y", "ctx"] } } }));
    await run(["-y", "ctx2"], { failRemove: true }, true);
    expect(pendingAddAt(loadState(), LOC)).toEqual([]);
    writeFileSync(claudeJson(), JSON.stringify({ mcpServers: {} }));
    const state = loadState();
    const captured = await capture(device(), policy(["-y", "ctx2"]), { state, checkouts: [] });
    expect(captured.needsYou.map((n) => n.reason_code)).toEqual(["removed_locally"]);
    expect(removedAt(state, LOC)).toEqual(["ctx"]);
  });

  it.each([
    ["fails", { failAdd: true }],
    ["times out", { throwAdd: true }],
  ] as const)("records a pending add when the re-add %s, instead of leaving the absence to read as a removal", async (_label, mode) => {
    await run(["-y", "ctx"]);
    expect(json(claudeJson()).mcpServers!.ctx).toEqual({ type: "stdio", command: "npx", args: ["-y", "ctx"] });

    const failed = await run(["-y", "ctx2"], mode);
    expect(failed.needsYou.map((n) => n.reason_code)).toContain("mcp_failed");
    expect(json(claudeJson()).mcpServers!.ctx).toBeUndefined();
    // Capture must read this absence as enplace's own failure, not the user's removal.
    expect(pendingAddAt(failed.state, LOC)).toEqual(["ctx"]);
    const captured = await capture(device(), policy(["-y", "ctx2"]), { state: loadState(), checkouts: [], getSecret: async () => null });
    expect(captured.needsYou.map((n) => n.reason_code)).not.toContain("removed_locally");

    const retried = await run(["-y", "ctx2"]);
    expect(retried.res.needsYou).toEqual([]);
    expect(json(claudeJson()).mcpServers!.ctx).toEqual({ type: "stdio", command: "npx", args: ["-y", "ctx2"] });
    expect(pendingAddAt(retried.state, LOC)).toEqual([]);
  });

  it.each([
    ["exits non-zero", "fail"],
    ["times out", "throw"],
  ] as const)("records a pending add when the pre-add remove %s after deleting the entry", async (_label, removeAfterWrite) => {
    await run(["-y", "ctx"]);
    const failed = await run(["-y", "ctx2"], { removeAfterWrite });
    expect(failed.needsYou.map((n) => n.reason_code)).toContain("mcp_failed");
    expect(json(claudeJson()).mcpServers!.ctx).toBeUndefined();
    expect(pendingAddAt(loadState(), LOC)).toEqual(["ctx"]);

    const state = loadState();
    const captured = await capture(device(), policy(["-y", "ctx2"]), { state, checkouts: [], getSecret: async () => null });
    expect(captured.needsYou.map((n) => n.reason_code)).not.toContain("removed_locally");
    expect(removedAt(state, LOC)).toEqual([]);

    const retried = await run(["-y", "ctx2"]);
    expect(retried.res.needsYou).toEqual([]);
    expect(json(claudeJson()).mcpServers!.ctx).toEqual({ type: "stdio", command: "npx", args: ["-y", "ctx2"] });
    expect(pendingAddAt(loadState(), LOC)).toEqual([]);
  });

  const [ctx, ctx2, zed, zed2] = [server("ctx", ["ctx"]), server("ctx", ["ctx2"]), server("zed", ["zed"]), server("zed", ["zed2"])];
  it.each([
    ["the remove of an updated server", ctx + zed, ctx2 + zed2, "remove", { ctx: "ctx2", zed: "zed2" }],
    ["the add of a new server", ctx, ctx2 + zed, "add-json", { ctx: "ctx2", zed: "zed" }],
    ["the remove of a dropped server", ctx + zed, ctx2, "remove", { ctx: "ctx2" }],
  ] as const)("keeps one server's pending add when %s throws in the same run", async (_label, before, after, verb, want) => {
    await runPolicy(before);
    const failed = await runPolicy(after, { failAdd: true, only: "ctx", throwOn: { verb, name: "zed" } });
    expect(pendingAddAt(loadState(), LOC)).toEqual(["ctx"]);
    expect(failed.res.needsYou.map((n) => [n.reason_code, /update (\w+)/.exec(n.action ?? "")?.[1]]).sort()).toEqual([["mcp_failed", "ctx"], ["mcp_failed", "zed"]]);

    const state = loadState();
    const captured = await capture(device(), after, { state, checkouts: [], getSecret: async () => null });
    expect(captured.needsYou.map((n) => n.reason_code)).not.toContain("removed_locally");
    expect(removedAt(state, LOC)).toEqual([]);

    const retried = await runPolicy(after);
    expect(retried.res.needsYou).toEqual([]);
    const servers = json(claudeJson()).mcpServers as Record<string, { args: string[] }>;
    expect(Object.fromEntries(Object.entries(servers).map(([n, s]) => [n, s.args[0]]))).toEqual(want);
    expect(pendingAddAt(loadState(), LOC)).toEqual([]);
  });

  it("marks an add the missing claude command stranded after a successful remove", async () => {
    await run(["-y", "ctx"]);
    const failed = await run(["-y", "ctx2"], { missingAdd: true });
    expect(failed.needsYou.map((n) => n.reason_code)).toEqual(expect.arrayContaining(["claude_missing"]));
    expect(json(claudeJson()).mcpServers!.ctx).toBeUndefined();
    expect(pendingAddAt(failed.state, LOC)).toEqual(["ctx"]);
  });

  it("drops the marker when the policy stops wanting the entry", async () => {
    await run(["-y", "ctx"]);
    await run(["-y", "ctx2"], { failAdd: true });
    const state: State = loadState();
    const { policy: p } = parsePolicy(`[mcp.ctx]\ncommand = "npx"\n`, []);
    const plan = await planMcp(p, device(), await renderScope(device()), state, { getSecret: async () => null });
    await applyMcp(plan.actions, state, { run: fakeClaude() });
    expect(pendingAddAt(state, LOC)).toEqual([]);
  });
});
