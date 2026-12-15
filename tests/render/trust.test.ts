import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import { checkoutAt, type Device } from "../../src/device.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { applyMcp, planMcp } from "../../src/render/mcp.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
let repo: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  lib = join(home, "lib");
  mkdirSync(join(lib, "x"), { recursive: true });
  writeFileSync(join(lib, "x/SKILL.md"), "---\nname: x\n---\n");
  repo = join(home, "code/app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "remote", "add", "origin", "git@github.com:o/app.git");
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const trust = (decisions: Record<string, boolean | null>, settings?: Record<string, unknown>) => {
  const dir = join(home, ".pi/agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "trust.json"), JSON.stringify(decisions));
  if (settings) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
};

const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const POLICY = `[mcp.ctx]
command = "npx"
repos   = ["github.com/o/app"]

[skills]
x = { repos = ["github.com/o/app"] }
`;

async function run() {
  const { policy, errors } = parsePolicy(POLICY, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const links = await planLinks(policy, device(), await renderScope(device()), state);
  await applyLinks(links.actions, state);
  const mcp = await planMcp(policy, device(), await renderScope(device()), state, { getSecret: async () => null });
  await applyMcp(mcp.actions, state, { run: async () => ({ status: 0, stdout: "", stderr: "" }) });
  const co = await checkoutAt(repo);
  return { needsYou: [...links.needsYou, ...mcp.needsYou], co };
}

describe("Pi project trust", () => {
  it("reports a folder Pi will not load project resources from", async () => {
    const { needsYou, co } = await run();
    const pi = needsYou.filter((n) => n.reason_code === "pi_untrusted");
    expect(new Set(pi.map((n) => n.agent))).toEqual(new Set(["pi"]));
    expect(pi.every((n) => n.action.includes(co.path))).toBe(true);
    expect(pi.length).toBeGreaterThan(0);
  });

  it("stays quiet once Pi has a saved decision or a trust-all default", async () => {
    trust({ [repo]: true });
    expect((await run()).needsYou.filter((n) => n.reason_code === "pi_untrusted")).toEqual([]);

    writeFileSync(join(home, ".pi/agent/trust.json"), "{}");
    writeFileSync(join(home, ".pi/agent/settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
    expect((await run()).needsYou.filter((n) => n.reason_code === "pi_untrusted")).toEqual([]);
  });

  it("honours a declined saved decision", async () => {
    trust({ [dirname(repo)]: false });
    const { needsYou } = await run();
    expect(needsYou.filter((n) => n.reason_code === "pi_untrusted").length).toBeGreaterThan(0);
  });
});
