import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import type { Runner } from "../src/exec.js";
import { NAME } from "../src/name.js";
import type { SyncDeps } from "../src/sync.js";
import { cliRepos } from "./helpers/cli-fixture.js";
import { denyPublickey, git } from "./helpers/git.js";

const cli = new URL("../dist/cli.js", import.meta.url).pathname;

const SPEC_COMMANDS = [
  "give", "only", "deny", "revoke", "fmt", "new", "adopt", "retire", "install",
  "group", "source", "secret", "sync", "status", "explain", "matrix", "log", "install-device",
];

describe("cli binary", () => {
  it("--help lists every spec command", () => {
    expect(existsSync(cli)).toBe(true);
    const out = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
    const listed = out.split("Commands:")[1]!.split("\n").map((l) => l.trim().split(/\s+/)[0]);
    for (const name of SPEC_COMMANDS) expect(listed).toContain(name);
  });
});

const POLICY = `[groups]
side-project = ["github.com/friend/side-project"]
billing      = ["github.com/acme/billing-worker"]

[skills]
pr  = {}
to-spec = { repos = ["billing"] }

[mcp.datadog]
command = "datadog-mcp"
agents  = ["pi"]
repos   = ["side-project"]

[mcp.atlas]
url       = "https://atlas.example.com/mcp"
sensitive = true
agents    = []

[exports]
billing = { pr = "mirror" }
`;

const INVENTORY = `device = "macbook"

[external."plugin:org-skills"]
owner    = "Acme org, managed settings"
agents   = ["claude"]
scope    = "everywhere"
provides = ["skill:org-skills:executing-plans"]
control  = "none"
`;

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
const okRunner: Runner = async () => ({ status: 0, stdout: "", stderr: "" });
const skill = (dir: string, name: string) => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
};

let saved: Record<string, string | undefined>;
let fx: { home: string; clone: string; bare: string; deps: SyncDeps };

function setup() {
  const { bare, home, clone } = cliRepos(POLICY, { "devices/macbook.toml": INVENTORY });
  const cfg = join(home, ".config", NAME);
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "device.toml"), `device = "macbook"\nrepo = ${JSON.stringify(clone)}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n`);
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  // Pi loads project resources only in trusted folders; the fixture home is trusted.
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/trust.json"), JSON.stringify({ [home]: true }));
  const deps: SyncDeps = {
    run: okRunner, cwd: home, env: process.env, getSecret: async () => null, setSecret: async () => undefined,
    clock: () => new Date("2026-11-01T12:00:00Z"), managedSettingsFile: join(home, "managed-settings.json"),
  };
  return { home, clone, bare, deps };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  fx = setup();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const cmd = (...argv: string[]) => run(argv, fx.deps);
const policyText = () => readFileSync(join(fx.clone, "enplace.toml"), "utf8");
const remotePolicy = () => git(fx.bare, "show", "main:enplace.toml");

describe("item commands", () => {
  it("deny Datadog on Claude is no change and names the entry that already decides it", async () => {
    const r = await cmd("deny", "mcp:datadog", "--agent", "claude");
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^Changed: Nothing\.$/m);
    expect(r.stdout).toContain("mcp.datadog reaches pi in side-project, so this deny changes nothing");
    expect(policyText()).toBe(POLICY);
  });

  it("refuses an edit against an org plugin with exit 2, naming the [external] entry", async () => {
    const r = await cmd("deny", "skill:org-skills:executing-plans", "--agent", "claude");
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('[external."plugin:org-skills"] in devices/macbook.toml records this org plugin');
    expect(policyText()).toBe(POLICY);
  });

  it.each([
    [["deny", "skill:pr", "--agent", "codex", "--yes"], 'pr  = { agents = { except = ["codex"] } }'],
    [["give", "mcp:datadog", "--repo", "billing-worker"], "acme/billing-worker"],
  ])("%j applies to an item the policy owns although a team repo also commits it", async (argv, written) => {
    const team = `\n[external."repo-skills:github.com/friend/side-project"]\nowner    = "repo team"\nagents   = ["codex", "pi"]\nscope    = "repo:github.com/friend/side-project"\nprovides = ["skill:pr", "mcp:datadog"]\ncontrol  = "personal copy wins a name clash; otherwise none"\n`;
    writeFileSync(join(fx.clone, "devices/macbook.toml"), INVENTORY + team);
    git(fx.clone, "commit", "-qam", "team entry");
    git(fx.clone, "push", "-q");
    const r = await cmd(...argv);
    expect(r.code).not.toBe(2);
    expect(remotePolicy()).toContain(written);
  });

  it("a wide give prints a plan, then applies with --yes", async () => {
    const plan = await cmd("give", "skill:grill-with-docs");
    expect(plan.code).toBe(2);
    expect(plan.stdout).toContain(`Next: ${NAME} give skill:grill-with-docs --yes\n`);
    expect(policyText()).toBe(POLICY);

    const done = await cmd("give", "skill:grill-with-docs", "--yes");
    expect(done.code).toBe(0);
    expect(remotePolicy()).toMatch(/^grill-with-docs = \{\}$/m);
    expect(lstatSync(join(fx.home, ".claude/skills/grill-with-docs")).isSymbolicLink()).toBe(true);
  });

  it("a repeated command is no change", async () => {
    const first = await cmd("give", "skill:grill-with-docs", "--repo", "billing-worker");
    expect(first.code).toBe(0);
    const head = git(fx.bare, "rev-parse", "main");
    const again = await cmd("give", "skill:grill-with-docs", "--repo", "billing-worker", "--json");
    expect(JSON.parse(again.stdout).status).toBe("no_change");
    expect(again.code).toBe(0);
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });

  it("an unknown repo suggests the closest name and resolves no effects", async () => {
    const r = await cmd("give", "skill:pr", "--repo", "billing-wroker", "--json");
    expect(r.code).toBe(2);
    const json = JSON.parse(r.stdout);
    expect(json.effect).toEqual([]);
    expect(json.unchanged[0].reason).toContain("Closest match: billing-worker");
  });

  it("revoke removes the item's entry, which leaves it unmanaged", async () => {
    const r = await cmd("revoke", "skill:to-spec", "--yes");
    expect(r.code).toBe(0);
    expect(remotePolicy()).not.toMatch(/^to-spec\s*=/m);
  });

  it("an only edit plans its removals outside the target", async () => {
    const r = await cmd("only", "skill:pr", "--repo", "billing-worker", "--json");
    expect(r.code).toBe(2);
    const json = JSON.parse(r.stdout);
    expect(json.status).toBe("planned");
    expect(json.effect).toContainEqual(expect.objectContaining({ item: "skill:pr", agent: "claude", scope: "user", before: "enabled", after: "absent" }));
    expect(policyText()).toBe(POLICY);
  });

  it("a command that cannot commit is committed by the next command once git identity is set", async () => {
    git(fx.clone, "config", "--unset", "user.name");
    git(fx.clone, "config", "--unset", "user.email");
    const first = await cmd("give", "skill:grill-with-docs", "--repo", "billing", "--json");
    expect(first.code).toBe(1);
    expect(JSON.parse(first.stdout).needs_you.map((n: { reason_code: string }) => n.reason_code)).toContain("uncommitted_sync_edits");
    git(fx.clone, "config", "user.name", "t");
    git(fx.clone, "config", "user.email", "t@example.com");
    const next = await cmd("give", "skill:grill-with-docs", "--repo", "side-project");
    expect(next.code).toBe(0);
    expect(remotePolicy()).toContain('grill-with-docs = { repos = ["billing", "side-project"] }');
  });

  it("an offline push keeps the local commit and notes it as pending", async () => {
    git(fx.clone, "remote", "set-url", "origin", "http://127.0.0.1:9/x.git");
    const r = await cmd("give", "skill:grill-with-docs", "--repo", "billing", "--json");
    const json = JSON.parse(r.stdout);
    expect(r.code).toBe(0);
    expect(json.pushed).toBe(false);
    expect(json.unchanged).toContainEqual(expect.objectContaining({ reason_code: "push_pending" }));
    expect(json.unchanged.find((u: { reason_code: string }) => u.reason_code === "push_pending").reason).not.toContain("\n");
  });

  it("a denied ssh key on fetch and push is one push_auth under Needs you, not pending", async () => {
    denyPublickey(fx.home, fx.clone);
    const r = await cmd("give", "skill:grill-with-docs", "--repo", "billing", "--json");
    const json = JSON.parse(r.stdout);
    expect(r.code).toBe(1);
    expect(json.needs_you.map((n: { reason_code: string }) => n.reason_code)).toEqual(["push_auth"]);
    expect(json.unchanged.map((u: { reason_code: string }) => u.reason_code)).not.toContain("push_pending");
  });

  it("a push the remote declines is push_rejected under Needs you, with a one-line reason", async () => {
    const hook = join(fx.bare, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const r = await cmd("give", "skill:grill-with-docs", "--repo", "billing", "--json");
    const json = JSON.parse(r.stdout);
    expect(r.code).toBe(1);
    expect(json.pushed).toBe(false);
    const n = json.needs_you.find((x: { reason_code: string }) => x.reason_code === "push_rejected");
    expect(n.action).toContain("declined");
    expect(n.action).not.toContain("\n");
    expect(json.unchanged.map((u: { reason_code: string }) => u.reason_code)).not.toContain("push_pending");
  });

  it("group edit replaces the group's repos", async () => {
    const r = await cmd("group", "edit", "billing", "--repos", "github.com/acme/billing-worker,github.com/acme/ledger", "--yes");
    expect(r.code).toBeLessThan(2);
    expect(remotePolicy()).toContain('billing      = ["github.com/acme/billing-worker", "github.com/acme/ledger"]');
  });

  it("reports changes the render sync made on its own", async () => {
    const dir = join(fx.home, ".claude/skills");
    skill(dir, "mcp-builder");
    const old = new Date("2026-10-01T00:00:00Z");
    for (const p of [join(dir, "mcp-builder/SKILL.md"), join(dir, "mcp-builder")]) utimesSync(p, old, old);
    const r = await cmd("give", "skill:grill-with-docs", "--repo", "billing", "--json");
    expect(JSON.parse(r.stdout).changed.map((c: { operation: string }) => c.operation)).toContain("adopt");
  });

  it("--dry-run of a change that needs no confirmation writes nothing and exits 0", async () => {
    const r = await cmd("give", "skill:grill-with-docs", "--repo", "billing-worker", "--dry-run");
    expect(r.code).toBe(0);
    expect(policyText()).toBe(POLICY);
    expect(existsSync(join(fx.home, "code/billing-worker/.claude/skills/grill-with-docs"))).toBe(false);
  });
});

describe("agent homes", () => {
  // A second Claude account runs its sessions with its own CLAUDE_CONFIG_DIR, which has no organization settings.
  it("a sync started with another account's CLAUDE_CONFIG_DIR records the org plugins of the device's Claude home", async () => {
    const claude = join(fx.home, ".claude");
    const install = join(claude, "plugins/cache/acme/org-tools/1.0.0");
    skill(join(install, "skills"), "release-notes");
    writeFileSync(join(claude, "remote-settings.json"), JSON.stringify({ enabledPlugins: { "org-tools@acme": true } }));
    writeFileSync(join(claude, "plugins/installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "org-tools@acme": [{ scope: "managed", installPath: install }] } }));
    const other = join(fx.home, ".claude-other");
    mkdirSync(other, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = other;

    expect((await cmd("sync")).code).toBe(0);
    const inventory = readFileSync(join(fx.clone, "devices/macbook.toml"), "utf8");
    expect(inventory).toContain('id = "org-tools@acme"');
    expect(inventory).toContain('[external."plugin:org-tools"]');
  });

  it("a command run before the device file exists, like the first install, uses the default homes", async () => {
    rmSync(join(fx.home, ".config", NAME, "device.toml"));
    process.env.CLAUDE_CONFIG_DIR = join(fx.home, ".claude-other");
    await cmd("status");
    expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });
});

describe("an entry edit prints the entry before and after", () => {
  it.each([
    ["give", ["give", "skill:to-spec", "--repo", "side-project"], 'to-spec = { repos = ["billing"] }', 'to-spec = { repos = ["billing", "side-project"] }'],
    ["deny", ["deny", "skill:pr", "--agent", "codex"], "pr  = {}", 'pr  = { agents = { except = ["codex"] } }'],
    ["only", ["only", "skill:to-spec", "--agent", "claude"], 'to-spec = { repos = ["billing"] }', 'to-spec = { agents = ["claude"], repos = ["billing"] }'],
    ["revoke", ["revoke", "skill:to-spec"], 'to-spec = { repos = ["billing"] }', "(no entry)"],
  ])("%s", async (_verb, argv, before, after) => {
    const r = await cmd(...argv, "--yes");
    expect(r.code).toBeLessThan(2);
    expect(r.stdout.split("\n").slice(1, 3)).toEqual([`  before: ${before}`, `  after:  ${after}`]);
  });
});

describe("import", () => {
  it("--yes refuses while another run holds the lock", async () => {
    writeFileSync(join(fx.home, ".config", NAME, "sync.lock"), JSON.stringify({ pid: 1, host: "x", at: Date.now(), owner: "other" }));
    const r = await run(["import", "--yes", "--force"], { ...fx.deps, lockWaitMs: 300 });
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("holds the lock");
    expect(policyText()).toBe(POLICY);
  });
});

describe("skill commands", () => {
  it("new creates the skill in the library and gives it", async () => {
    const r = await cmd("new", "release-checklist", "--repo", "billing");
    expect(r.code).toBe(0);
    expect(git(fx.bare, "ls-tree", "-r", "--name-only", "main")).toContain("release-checklist/SKILL.md");
    expect(remotePolicy()).toContain('release-checklist = { repos = ["billing"] }');
    expect((await cmd("new", "release-checklist")).code).toBe(2);
  });

  it("retire marks the skill retired with today's date", async () => {
    const r = await cmd("retire", "to-spec", "--yes");
    expect(r.code).toBe(0);
    expect(remotePolicy()).toMatch(/to-spec = \{ lifecycle = "retired", since = "2026-11-01" \}/);
  });
});

const L = (s: string) => new RegExp(`^${s}$`);
const EFFECT = String.raw`Effect: \S+ \| \S+ x \S+ \| [a-z]+(, planned)? \| .+ -> .+\.`;
const UNKNOWN = (kind: string) => [
  L(String.raw`Changed: Nothing\.`),
  L(String.raw`Effect: The request has an unknown ${kind}\. No target was resolved\.`),
  L(String.raw`Unchanged: enplace\.toml and harness files\. Unknown ${kind}: \S+\. Closest match: \S+\.`),
  L(String.raw`Needs you: Confirm the intended ${kind}\.`),
  L(String.raw`Next: Use \S+ and retry\.`),
];

type Shape = (RegExp | { many: RegExp })[];
const many = (s: string) => ({ many: L(s) });

const TEMPLATES: Record<string, Shape> = {
  applied: [
    L(String.raw`Changed: Gave skill:grill-with-docs to billing\.`), L("  before: (no entry)"), L(String.raw`  after:  grill-with-docs = \{ repos = \["billing"\] \}`), many(EFFECT), L(String.raw`Unchanged: .+\.`), L(String.raw`Needs you: Nothing\.`), L(String.raw`Next: Nothing\.`)],
  noChange: [L(String.raw`Changed: Nothing\.`), many(EFFECT), L(String.raw`Unchanged: .+\.`), L(String.raw`Needs you: Nothing\.`), L(String.raw`Next: Nothing\.`)],
  plan: [
    L(String.raw`Changed: Nothing\. This is a plan\.`), many(String.raw`Effect: \S+ \| \S+ x \S+ \| [a-z]+, planned \| .+ -> .+\.`),
    L(String.raw`Unchanged: enplace\.toml and harness files\. This change needs --yes\.`),
    L(String.raw`Needs you: Review (these \d+ effects|this effect)\.`), L(`Next: ${NAME} .+ --yes`),
  ],
  refusedExternal: [
    L(String.raw`Changed: Nothing\.`), many(String.raw`Effect: \S+ \| \S+ x \S+ \| external \| (\S+) -> \1\.`),
    L(String.raw`Unchanged: \[external\."[^"]+"\] in devices/\S+\.toml records this .+\. ${NAME} cannot change it\.`),
    L(String.raw`Needs you: .+\.`), L(String.raw`Next: .+\.`),
  ],
  refusedSensitive: [
    L(String.raw`Changed: Nothing\.`), many(String.raw`Effect: mcp:atlas \| \S+ x everywhere \| policy \| (\S+) -> \1\.`),
    L(String.raw`Unchanged: mcp:atlas is sensitive\. ${NAME} will not give it to everywhere\.`),
    L(String.raw`Needs you: Choose named repos and agents\.`), L(String.raw`Next: Replace everywhere with those targets, then retry\.`),
  ],
  unknownItem: UNKNOWN("item"),
  unknownAgent: UNKNOWN("agent"),
  unknownRepo: UNKNOWN("repo"),
  explain: [
    L(String.raw`Changed: Nothing\. Explain is read-only\.`), many(String.raw`Effect: \S+ \| \S+ x \S+ \| policy \| (\S+) -> \1\.`),
    L(String.raw`Unchanged: .+\.`), L(String.raw`Needs you: Nothing\.`), L(String.raw`Next: Nothing\.`),
  ],
  matrix: [
    L(String.raw`Changed: Nothing\. Matrix is read-only\.`), L("Effect:"), L(String.raw`Item \| Agent \| Scope \| Layer \| Before \| After \| Reason`),
    many(String.raw`\S+ \| \S+ \| \S+ \| policy \| (\S+) \| \1 \| .+`), L(String.raw`Unchanged: .+\.`), L(String.raw`Needs you: Nothing\.`), L(String.raw`Next: Nothing\.`),
  ],
  log: [
    L(String.raw`Changed: Nothing\. Log is read-only\.`), L(String.raw`Effect: None\. This command reads history\.`),
    L(String.raw`Unchanged: Current state\. The log records earlier changes\.`), L(String.raw`Needs you: Nothing\.`), L(String.raw`Next: Nothing\.`),
    { many: L(String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \S+ .+`) },
  ],
  retiredTracked: [
    L(String.raw`Changed: Retired skill:pr and removed its managed links\.`),
    many(String.raw`Effect: skill:pr \| \S+ x \S+ \| policy \| \S+ -> retired\.`),
    many(String.raw`Effect: skill:pr \| \S+ x \S+ \| config \| \S+ -> absent\.`),
    L(String.raw`Unchanged: billing’s tracked copy\. ${NAME} does not edit team-committed skills\.`),
    L(String.raw`Needs you: Remove the tracked copy through repo review\.`), L(String.raw`Next: Open the removal change in billing\.`),
  ],
  retiredComplete: [
    L(String.raw`Changed: Retired skill:to-spec and removed its managed links\.`),
    many(String.raw`Effect: skill:to-spec \| \S+ x \S+ \| policy \| \S+ -> retired\.`),
    many(String.raw`Effect: skill:to-spec \| \S+ x \S+ \| config \| \S+ -> absent\.`),
    L(String.raw`Unchanged: .+\.`), L(String.raw`Needs you: Nothing\.`), L(String.raw`Next: Nothing\.`),
  ],
  adopted: [
    L(String.raw`Changed: Adopted skill:mcp-builder from Claude into the library\.`),
    L(String.raw`Effect: skill:mcp-builder \| Claude x user \| source \| harness folder -> library link\.`),
    many(String.raw`Effect: \S+ \| \S+ x \S+ \| config \| .+ -> .+\.`),
    L(String.raw`Unchanged: The skill content and Claude selection\. Adoption keeps both\.`),
    L(String.raw`Needs you: Nothing\.`), L(String.raw`Next: Edit the library copy to update this skill\.`),
  ],
  sync: [
    L(String.raw`Changed: Pulled \d+ commits?\. Adopted \d+ skills?\. Captured \d+ changes?\. Rendered \d+ files?\. Pushed \d+ commits?\.`),
    many(EFFECT), L(String.raw`Unchanged: .+\.`), L(String.raw`Needs you: .+\.`), L(String.raw`Next: .+\.`),
  ],
  status: [
    L(String.raw`Changed: Nothing\. Status is read-only\.`), many(String.raw`Effect: .+\.`),
    L(String.raw`Unchanged: .+\.`), L(String.raw`Needs you: .+\.`), L(String.raw`Next: .+`),
  ],
};

function matchShape(text: string, shape: Shape) {
  const lines = text.trimEnd().split("\n");
  let i = 0;
  for (const part of shape) {
    if (part instanceof RegExp) {
      expect(lines[i], `line ${i}`).toMatch(part);
      i++;
    } else {
      expect(lines[i], `line ${i}`).toMatch(part.many);
      while (i < lines.length && part.many.test(lines[i]!)) i++;
    }
  }
  expect(lines.slice(i)).toEqual([]);
}

const CASES: [string, string, string[], (() => void | Promise<void>)?][] = [
  ["give one repo", "applied", ["give", "skill:grill-with-docs", "--repo", "billing"]],
  ["deny already off", "noChange", ["deny", "mcp:datadog", "--agent", "claude"]],
  ["wide give", "plan", ["give", "skill:grill-with-docs"]],
  ["org plugin", "refusedExternal", ["deny", "skill:org-skills:executing-plans", "--agent", "claude"]],
  ["sensitive everywhere", "refusedSensitive", ["give", "mcp:atlas"]],
  ["unknown item", "unknownItem", ["give", "skill:grlil-with-docs", "--repo", "billing"]],
  ["unknown agent", "unknownAgent", ["give", "skill:pr", "--agent", "cluade"]],
  ["unknown repo", "unknownRepo", ["give", "skill:pr", "--repo", "github.com/acme/billing-wroker"]],
  ["explain", "explain", ["explain", "mcp:datadog", "--agent", "claude", "--repo", "side-project"]],
  ["matrix", "matrix", ["matrix", "--repo", "billing-worker"]],
  ["log", "log", ["log"], () => writeFileSync(join(fx.home, ".config", NAME, "journal.jsonl"), JSON.stringify({
    timestamp: "2026-11-01T10:00:00Z", event: "applied", item: "skill:pr", agent: "pi", scope: "user", layer: "config", before: "absent", after: "linked", reason_code: null,
  }) + "\n")],
  ["retire with tracked copies", "retiredTracked", ["retire", "pr", "--yes"], async () => { await cmd("sync"); }],
  ["retire complete", "retiredComplete", ["retire", "to-spec", "--yes"], async () => { await cmd("sync"); }],
  ["adopt", "adopted", ["adopt", "PATH"], () => skill(join(fx.home, ".claude/skills"), "mcp-builder")],
  ["sync", "sync", ["sync"]],
  ["status", "status", ["status"]],
];

// A server an earlier capture took from Codex, whose entry leaves out Claude, Pi and Antigravity.
const NATIVE_CU = `[mcp_servers.computer-use]\ncommand = "npx"\nargs = ["-y", "computer-use"]\n`;
const withCU = (agents: string) => POLICY.replace("[exports]", `[mcp.computer-use]\ncommand = "npx"\nargs = ["-y", "computer-use"]\nagents = ${agents}\n\n[exports]`);
const CAPTURED_CU = withCU(`{ except = ["claude", "pi", "antigravity"] }`);
const CODEX_IGNORES_CU = `\n[agents.codex.mcp]\nignore = ["computer-use"]\n`;
const codexConfig = () => join(fx.home, ".codex/config.toml");

describe("ignore", () => {
  it("plans to release a captured server and drop its unused entry, then keeps Codex's own", async () => {
    writeFileSync(join(fx.clone, "enplace.toml"), CAPTURED_CU);
    git(fx.clone, "commit", "-qam", "captured");
    git(fx.clone, "push", "-q");
    mkdirSync(join(fx.home, ".codex"), { recursive: true });
    writeFileSync(codexConfig(), NATIVE_CU);
    await cmd("sync");
    const owned = () => readFileSync(join(fx.home, ".config", NAME, "owned.json"), "utf8");
    expect(owned()).toContain("#computer-use");
    const before = policyText();

    const plan = await cmd("ignore", "mcp:computer-use", "--agent", "codex");
    expect(plan.code).toBe(2);
    matchShape(plan.stdout, TEMPLATES.plan!);
    expect(plan.stdout.split("\n").filter((l) => l.startsWith("Effect:"))).toEqual([
      "Effect: mcp:computer-use | Codex x everywhere | policy, planned | captured -> ignored.",
      "Effect: mcp:computer-use | Codex x user | config, planned | owned -> released.",
      "Effect: mcp:computer-use | all x everywhere | policy, planned | defined -> removed.",
    ]);
    expect(policyText()).toBe(before);

    const done = await cmd("ignore", "mcp:computer-use", "--agent", "codex", "--yes");
    expect(done.code).toBeLessThan(2);
    const text = remotePolicy();
    expect(text).toContain('[agents.codex.mcp]\nignore = ["computer-use"]\n');
    expect(text).not.toMatch(/mcp[.:]computer-use/);
    expect(readFileSync(codexConfig(), "utf8")).toBe(NATIVE_CU);
    expect(owned()).not.toContain("#computer-use");
  }, 30_000);

  it.each([
    ["no leftovers", POLICY, 0, [
      "Effect: None.",
      "Unchanged: mcp:computer-use is already on Codex’s ignore list. Nothing was written.",
    ]],
    ["an entry no other agent sees", CAPTURED_CU, 2, [
      "Effect: mcp:computer-use | all x everywhere | policy, planned | defined -> removed.",
    ]],
    ["an entry Pi still uses", withCU(`{ except = ["claude", "antigravity"] }`), 0, [
      "[mcp.computer-use] in enplace.toml. Pi still uses mcp:computer-use",
    ]],
  ] as const)("checks leftovers for a name already on the ignore list: %s", async (_name, policy, code, lines) => {
    writeFileSync(join(fx.clone, "enplace.toml"), policy + CODEX_IGNORES_CU);
    git(fx.clone, "commit", "-qam", "ignored by hand");
    git(fx.clone, "push", "-q");
    const before = policyText();
    const r = await cmd("ignore", "mcp:computer-use", "--agent", "codex");
    expect(r.code).toBe(code);
    for (const line of lines) expect(r.stdout).toContain(line);
    expect(policyText()).toBe(before);
  }, 30_000);

  it("ignores a server the policy does not know without a plan, and unignore takes the table back out", async () => {
    const r = await cmd("ignore", "mcp:node_repl", "--agent", "codex");
    expect(r.code).toBeLessThan(2);
    expect(remotePolicy()).toContain('[agents.codex.mcp]\nignore = ["node_repl"]\n');
    const back = await cmd("unignore", "mcp:node_repl", "--agent", "codex");
    expect(back.code).toBeLessThan(2);
    expect(remotePolicy()).not.toMatch(/\[agents\.|node_repl/);
  }, 30_000);
});

describe("printed results match their docs/cli-messages.md template", () => {
  it.each(CASES)("%s", async (_name, template, argv, prep) => {
    await prep?.();
    const args = argv.map((a) => (a === "PATH" ? join(fx.home, ".claude/skills/mcp-builder") : a));
    const r = await cmd(...args);
    matchShape(r.stdout, TEMPLATES[template]!);
  });

  it("--json prints one JSON object and nothing else", async () => {
    const r = await cmd("deny", "mcp:datadog", "--agent", "claude", "--json");
    expect(Object.keys(JSON.parse(r.stdout))).toEqual(["status", "changed", "effect", "unchanged", "needs_you", "next", "commit", "pushed"]);
  });
});
