import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import type { Device } from "../src/device.js";
import { importMachine } from "../src/importer.js";
import { parsePolicy } from "../src/policy/parse.js";
import { treeHash, withStamp } from "../src/render/exports.js";
import { applyOverrides, planOverrides } from "../src/render/overrides.js";
import { checkoutAt } from "../src/device.js";
import { loadState } from "../src/state.js";
import { ownedAt } from "../src/surfaces.js";
import type { SyncDeps } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
const ATLAS = "https://atlas.example.com/mcp";
const INITECH = ["ledger", "billing-worker", "acme-flow"];
const SKILLS = ["pr", "grill-with-docs", "to-spec", "datadog-search"];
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
const link = (target: string, path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
};
const skillMd = (name: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\nBody of ${name}.\n`;
const lib = () => join(home, "skills");
const deck = () => join(home, "code/side-project");
const initech = (n: string) => join(home, "code/acme", n);
const device = (): Device => ({ device: "mac", repo: lib(), searchRoots: [join(home, "code")], linkKind: "symlink" });

function checkout(dir: string, remote: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", remote);
}

function fixture() {
  const bare = join(home, "remote.git");
  git(home, "init", "-q", "--bare", "-b", "main", bare);
  git(home, "clone", "-q", bare, lib());
  for (const s of SKILLS) write(join(lib(), s, "SKILL.md"), skillMd(s));
  git(lib(), "add", "-A");
  git(lib(), "commit", "-q", "-m", "library");
  git(lib(), "push", "-q", "-u", "origin", "main");
  const head = git(lib(), "rev-parse", "HEAD");

  for (const s of ["pr", "grill-with-docs", "to-spec"]) link(join(lib(), s), join(home, ".claude/skills", s));
  for (const s of ["pr", "grill-with-docs"]) link(join(lib(), s), join(home, ".agents/skills", s));
  write(join(home, ".claude/skills/doc-coauthoring/SKILL.md"), skillMd("doc-coauthoring"));

  checkout(deck(), "git@github.com:friend/side-project.git");
  const copy = join(deck(), ".agents/skills/pr");
  cpSync(join(lib(), "pr"), copy, { recursive: true });
  write(join(copy, "SKILL.md"), withStamp(skillMd("pr"), `${head}:${treeHash(join(lib(), "pr"))}`));
  git(deck(), "add", ".agents");
  git(deck(), "commit", "-q", "-m", "team copy");
  link(join(lib(), "datadog-search"), join(deck(), ".pi/skills/datadog-search"));
  write(join(deck(), ".pi/settings.json"), `{\n  "skills": ["!pr"]\n}\n`);
  write(join(home, ".codex/config.toml"), `model = "m"\n\n[[skills.config]]\npath = ${JSON.stringify(join(copy, "SKILL.md"))}\nenabled = false\n`);

  const exa = { command: "npx", args: ["-y", "exa-mcp", `${home}/exa.json`], env: { EXA_API_KEY: "secret-value" } };
  const projects: Record<string, unknown> = {};
  for (const n of INITECH) {
    checkout(initech(n), `https://github.com/acme/${n}.git`);
    write(join(initech(n), ".pi/mcp-adapter.json"), JSON.stringify({ mcpServers: { atlas: { url: ATLAS } } }, null, 2));
    write(join(initech(n), ".codex/config.toml"), `[mcp_servers.atlas]\nurl = "${ATLAS}"\n`);
    projects[initech(n)] = { mcpServers: { atlas: { type: "http", url: ATLAS } } };
  }
  (projects[initech("ledger")] as { mcpServers: Record<string, unknown> }).mcpServers.exa = exa;
  write(join(home, ".claude/.claude.json"), JSON.stringify({ mcpServers: { exa }, projects }, null, 2));
  write(join(home, ".pi/agent/mcp-adapter.json"), JSON.stringify({ mcpServers: { exa: { ...exa, args: ["-y", "other"] } } }));
}

const deps = (stored: Record<string, string>): SyncDeps => ({
  run: async () => ({ status: 0, stdout: "", stderr: "" }), clock: () => new Date(), cwd: home, env: process.env,
  getSecret: async (n) => stored[n] ?? null, setSecret: async (n, v) => { stored[n] = v; },
  managedSettingsFile: join(home, "managed-settings.json"),
});

describe("importMachine", () => {
  it("side-project overrides become owned state, not duplicates", async () => {
    fixture();
    const before = [readFileSync(join(deck(), ".pi/settings.json"), "utf8"), readFileSync(join(home, ".codex/config.toml"), "utf8")];
    const r = await importMachine(device(), { state: loadState() });
    const { policy, errors } = parsePolicy(r.policyText, SKILLS);
    expect(errors).toEqual([]);
    expect(policy.exports).toEqual({ "side-project": { pr: "mirror" } });

    const co = await checkoutAt(deck());
    const plan = await planOverrides(policy, device(), co, r.state);
    const out = await applyOverrides(plan.actions, r.state);
    expect(out.changed).toEqual([]);
    expect([readFileSync(join(deck(), ".pi/settings.json"), "utf8"), readFileSync(join(home, ".codex/config.toml"), "utf8")]).toEqual(before);
    expect(Object.keys(r.state.keys).filter((k) => k.startsWith("override:")).sort()).toEqual([
      `override:${join(home, ".codex/config.toml")}:skills-config-hand`,
      `override:${join(deck(), ".pi/settings.json")}:skills`,
    ]);
  });

  it("atlas entries become one definition reaching acme", async () => {
    fixture();
    const r = await importMachine(device(), { state: loadState() });
    const { policy } = parsePolicy(r.policyText, SKILLS);
    expect(policy.mcp.atlas).toEqual({ url: ATLAS });
    const rect = (item: string) => policy.reach[item]?.rects;
    const all = { kind: "all", written: "omitted" };
    expect(rect("mcp:atlas")).toEqual([{ agents: all, repos: { kind: "list", items: ["github.com/acme/*"] } }]);
    expect(rect("mcp:exa")).toEqual([{ agents: { kind: "list", items: ["claude"] }, repos: all }]);
    expect(rect("skill:to-spec")).toEqual([{ agents: { kind: "list", items: ["claude"] }, repos: all }]);
    expect(rect("skill:datadog-search")).toEqual([{ agents: { kind: "list", items: ["pi"] }, repos: { kind: "list", items: ["github.com/friend/side-project"] } }]);
    for (const n of INITECH) {
      for (const loc of [`claude:local:${initech(n)}`, `json:${join(initech(n), ".pi/mcp-adapter.json")}`, `codex:${join(initech(n), ".codex/config.toml")}`]) {
        expect(Object.keys(ownedAt(r.state, loc))).toEqual(["atlas"]);
      }
    }
    expect(policy.mcp.exa).toEqual({ command: "npx", args: ["-y", "exa-mcp", "{home}/exa.json"], env: ["EXA_API_KEY"] });
    expect(r.needsYou.map((n) => n.reason_code)).toContain("definition_conflict");
    expect(r.policyText).not.toContain(home);
    expect(r.policyText).not.toContain("secret-value");
    expect(r.secrets).toEqual([["EXA_API_KEY", "secret-value"]]);
    expect(r.needsYou).toContainEqual(expect.objectContaining({ reason_code: "mcp_duplicate_removed", scope: "repo:github.com/acme/ledger" }));
    expect(Object.keys(ownedAt(r.state, `claude:local:${initech("ledger")}`))).toEqual(["atlas"]);
  });

  it("a manual-only skill no agent links reaches no agent, and a linked one keeps its links", async () => {
    fixture();
    const manual = (name: string) => `---\nname: ${name}\ndisable-model-invocation: true\n---\nBody.\n`;
    write(join(lib(), "quiet", "SKILL.md"), manual("quiet"));
    write(join(lib(), "to-spec", "SKILL.md"), manual("to-spec"));
    const r = await importMachine(device(), { state: loadState() });
    const { policy, errors } = parsePolicy(r.policyText, [...SKILLS, "quiet"]);
    expect(errors).toEqual([]);
    expect(policy.skills.quiet).toEqual({ invocation: "manual" });
    expect(policy.reach["skill:quiet"]?.rects).toEqual([{ agents: { kind: "list", items: [] }, repos: { kind: "all", written: "omitted" } }]);
    expect(policy.reach["skill:to-spec"]?.rects).toEqual([{ agents: { kind: "list", items: ["claude"] }, repos: { kind: "all", written: "omitted" } }]);
  });

  it("doc-coauthoring in ~/.claude/skills becomes an intake candidate", async () => {
    fixture();
    const r = await importMachine(device(), { state: loadState() });
    const n = r.needsYou.find((x) => x.reason_code === "intake_candidate");
    expect(n?.action).toContain(join(home, ".claude/skills/doc-coauthoring"));
    expect(r.policyText).not.toContain("doc-coauthoring");
    expect(existsSync(join(home, ".claude/skills/doc-coauthoring/SKILL.md"))).toBe(true);
  });

  it("round trip: import --yes, then status reports no change", async () => {
    fixture();
    write(join(home, ".config/enplace/device.toml"), `device = "mac"\nrepo = ${JSON.stringify(lib())}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n`);
    const stored: Record<string, string> = {};
    const dry = await run(["import"], deps(stored));
    expect(dry.code).toBe(2);
    expect(existsSync(join(lib(), "enplace.toml"))).toBe(false);

    const done = await run(["import", "--yes"], deps(stored));
    expect(done.code).toBeLessThan(2);
    expect(stored).toEqual({ EXA_API_KEY: "secret-value" });
    expect((await run(["import", "--yes"], deps(stored))).code).toBe(2);
    git(lib(), "add", "enplace.toml");
    git(lib(), "commit", "-q", "-m", "import");
    git(lib(), "push", "-q");

    const st = await run(["status", "--json"], deps(stored));
    const json = JSON.parse(st.stdout) as { unchanged: { reason_code: string }[] };
    expect(json.unchanged.map((u) => u.reason_code)).toContain("in_sync");
    expect(json.unchanged.map((u) => u.reason_code)).not.toContain("config_drift");
  });
});
