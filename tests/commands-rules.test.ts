import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { loadWorkspace, type Workspace } from "../src/commands/common.js";
import { parse } from "smol-toml";
import { git } from "./helpers/git.js";
import { BASE_POLICY, installClaudePlugin, setupCli, writeRemote, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;

const cmd = (...argv: string[]) => run(argv, fx.deps);
const json = (text: string) => JSON.parse(text) as {
  status: string; commit: string; changed: { operation: string; summary: string }[]; effect: { item: string; agent: string; scope: string; layer: string; before: string; after: string }[];
  unchanged: { reason_code: string; reason: string }[]; needs_you: { reason_code: string; action: string }[];
};

function start(policy = BASE_POLICY, files: Record<string, string> = {}) {
  fx = setupCli(policy, files);
}

afterEach(() => fx?.restore());

const BAR_OFF_IN_APP = '[plugins]\nbar = { on = [{ agents = { except = ["claude"] } }, { agents = ["claude"], repos = { except = ["github.com/acme/app"] } }] }\n';

describe("a give that one rectangle cannot hold", () => {
  beforeEach(() => start(BASE_POLICY));

  it("adds a rectangle under on and says so", async () => {
    const r = await cmd("give", "mcp:datadog", "--agent", "codex", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBeLessThan(2);
    expect(json(r.stdout).changed[0]!.summary).toContain("mcp.datadog needs two rectangles, so it now lists them under on");
    expect(fx.remotePolicy()).toContain('on      = [\n  { agents = ["pi"], repos = ["side-project"] },\n  { agents = ["codex"], repos = ["github.com/acme/billing-worker"] },\n]');
  });
});

describe("A1: a retired skill", () => {
  beforeEach(() => start(BASE_POLICY.replace('to-spec = { repos = ["billing"] }', 'to-spec = { lifecycle = "retired", since = "2026-11-01" }')));

  it("is refused without writing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "skill:to-spec", "--agent", "claude", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.needs_you[0]!.reason_code).toBe("item_retired");
    expect(out.unchanged[0]!.reason).toContain("retires skill:to-spec");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("revoke on a skill entry with settings", () => {
  const withSettings = (settings: string) => BASE_POLICY.replace('to-spec = { repos = ["billing"] }', `to-spec = { ${settings}, repos = ["billing"] }`);

  it("turns the skill off and keeps its settings", async () => {
    start(withSettings('invocation = "manual", since = "2026-11-01"'));
    const r = await cmd("revoke", "skill:to-spec", "--yes");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toMatch(/^to-spec = \{ invocation = "manual", since = "2026-11-01", agents = \[\], repo_copy = \{\} \}$/m);
    expect(json((await cmd("revoke", "skill:to-spec", "--json")).stdout).status).toBe("no_change");
  });

  it("is refused for a retired skill", async () => {
    start(BASE_POLICY.replace('to-spec = { repos = ["billing"] }', 'to-spec = { lifecycle = "retired", since = "2026-11-01" }'));
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("revoke", "skill:to-spec", "--yes", "--json");
    expect(r.code).toBe(2);
    expect(json(r.stdout).needs_you[0]!.reason_code).toBe("item_retired");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: a grant an existing entry already covers", () => {
  beforeEach(() => start(BASE_POLICY));

  it("is no change, not a redundant write", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "skill:pr", "--repo", "billing-worker", "--json");
    expect(r.code).toBe(0);
    const out = json(r.stdout);
    expect(out.status).toBe("no_change");
    expect(out.unchanged[0]!.reason_code).toBe("already_matches");
    expect(out.unchanged[0]!.reason).toContain("skills.pr reaches every agent everywhere, so this give changes nothing");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: commands whose edit changes no selection still write", () => {
  beforeEach(() => start(BASE_POLICY));

  it("adds a group no entry names yet", async () => {
    const r = await cmd("group", "add", "contoso", "--repos", "github.com/acme/billing-worker");
    expect(r.code).toBeLessThan(2);
    expect(fx.remotePolicy()).toMatch(/^contoso\s+= \["github\.com\/acme\/billing-worker"\]$/m);
  });

  it("retires a skill that is not given anywhere", async () => {
    await cmd("revoke", "skill:to-spec", "--yes");
    const r = await cmd("retire", "to-spec", "--yes");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toMatch(/to-spec = \{ lifecycle = "retired"/);
  });
});

describe("a change whose skill would not load outside the discovered repos", () => {
  beforeEach(() => start(BASE_POLICY));

  it.each([
    ["a repo deny for an agent with no skill switch", ["deny", "skill:pr", "--agent", "pi", "--repo", "billing-worker"]],
    ["user scope only", ["only", "skill:pr", "--repo", "user"]],
  ])("is applied, not refused: %s", async (_label, argv) => {
    const r = await cmd(...argv, "--yes", "--json");
    const out = json(r.stdout);
    expect(out.status).toBe("applied");
    expect(out.needs_you.map((n) => n.reason_code)).not.toContain("cannot_enforce");
  });
});

describe("plugin items", () => {
  const entry = (agent: string, id: string, name: string, marketplace?: string) =>
    `[[plugins]]\nagent = "${agent}"\nid = "${id}"\nname = "${name}"\n${marketplace ? `marketplace = "${marketplace}"\n` : ""}scope = "user"\nprojects = []\nenabled = true\nskills = []\nmcp = []\n`;
  const claude = (id: string) => entry("claude", id, id.split("@")[0]!, id.split("@")[1]);
  const inventory = {
    "devices/macbook.toml": claude("foo@m1") + claude("foo@m2") + claude("superpowers@enplace-superpowers") + entry("pi", "../pkg", "@scope/pkg"),
    "devices/other.toml": claude("bar@m1"),
  };

  it.each([
    ["plugin:foo", "ambiguous_plugin", "plugin:foo@m1 and plugin:foo@m2"],
    ["plugin:foo@m1", null, ""],
    ["plugin:bar@m1", "unknown_item", "Use plugin:bar"],
    ["plugin:bar", null, ""],
    ["plugin:@scope/pkg", null, ""],
    ["plugin:superpowers", "unknown_item", "source:superpowers"],
  ])("deny %s", async (item, refusal, text) => {
    start(BASE_POLICY, inventory);
    const r = await cmd("deny", item, "--agent", "claude", "--repo", "billing-worker", "--yes", "--json");
    const out = json(r.stdout);
    if (refusal) {
      expect(out.status).toBe("refused");
      expect(out.needs_you[0]!.reason_code).toBe(refusal);
      expect(`${out.unchanged[0]!.reason} ${out.needs_you[0]!.action}`).toContain(text);
      return;
    }
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toContain('{ agents = ["claude"], repos = { except = ["github.com/acme/billing-worker"] } }');
    expect(out.effect).toContainEqual(expect.objectContaining({ item, agent: "claude", layer: "policy", before: "observed", after: "off" }));
  });

  it("a repo deny is written to the repo's checkout and reported as applied", async () => {
    start(BASE_POLICY, { "devices/macbook.toml": claude("bar@m1") });
    installClaudePlugin(fx.home, "bar@m1", []);
    const r = await cmd("deny", "plugin:bar", "--agent", "claude", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(0);
    expect(json(r.stdout).effect).toContainEqual(expect.objectContaining({
      item: "plugin:bar", agent: "claude", layer: "config", scope: "repo:github.com/acme/billing-worker", before: "observed", after: "disabled", state: "applied",
    }));
    expect(JSON.parse(readFileSync(join(fx.billing, ".claude/settings.local.json"), "utf8"))).toEqual({ enabledPlugins: { "bar@m1": false } });
  });

  it.each([
    [["--agent", "cursor"], "refused"],
    [[], "applied"],
  ])("with an agent that has no plugin switch, deny %j is %s", async (agent, status) => {
    start(`${BASE_POLICY}\n[agents.cursor]\nextends = "generic"\n`, { "devices/macbook.toml": claude("bar@m1") });
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("deny", "plugin:bar", ...agent, "--repo", "billing-worker", "--yes", "--json");
    const out = json(r.stdout);
    expect(out.status).toBe(status);
    if (status === "applied") return expect(out.needs_you.filter((n) => n.reason_code === "cannot_enforce")).toEqual([]);
    expect(out.needs_you[0]!.reason_code).toBe("cannot_enforce");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("--repo by path or URL", () => {
  beforeEach(() => start(BASE_POLICY));

  const checkout = (owner: string, origin = true) => {
    const dir = join(fx.home, "work", owner, "app");
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    if (origin) git(dir, "remote", "add", "origin", `git@github.com:${owner}/app.git`);
    return dir;
  };
  const deny = (repo: string) => cmd("deny", "skill:pr", "--agent", "codex", "--repo", repo, "--yes", "--json");
  const commits = (since: string) => git(fx.bare, "rev-list", "--count", `${since}..main`);

  it("writes the checkout's repo identity into the entry", async () => {
    const dir = checkout("acme");
    mkdirSync(join(dir, "src"));
    const out = json((await deny(join(dir, "src"))).stdout);
    expect(out.status).toBe("applied");
    expect(git(fx.bare, "show", out.commit, "--", "enplace.toml")).toContain('+  { agents = ["codex"], repos = { except = ["github.com/acme/app"] } },');
    expect(out.changed.map((c) => c.operation)).toEqual(["deny"]);
  });

  it("writes nothing when the edit changes nothing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("deny", "skill:to-spec", "--agent", "codex", "--repo", checkout("acme"), "--yes", "--json");
    expect(json(r.stdout).status).toBe("no_change");
    expect(fx.policy()).not.toContain("github.com/acme/app");
    expect(commits(head)).toBe("0");
  });

  it.each([
    ["a path that is not a git checkout", (d: string) => (mkdirSync(d, { recursive: true }), d), "not inside a git checkout"],
    ["a path that has no origin", () => checkout("acme", false), "has no origin remote"],
    ["a URL with no repo path", () => "https://github.com", "names no repo path"],
  ])("refuses %s", async (_n, make, text) => {
    const arg = make(join(fx.home, "work", "acme", "app"));
    const head = git(fx.bare, "rev-parse", "main");
    const out = json((await deny(arg)).stdout);
    expect(out.needs_you[0]!.reason_code).toBe("unknown_repo");
    expect(out.unchanged[0]!.reason).toContain(text);
    expect(commits(head)).toBe("0");
  });

  it.each([[["sync", "--here"]], [["sync"]], [["hook", "sync", "--checkout", "<dir>"]]])("%j in a checkout outside the search roots renders it, records it and lists it by folder name", async (argv) => {
    fx.restore();
    start(`${BASE_POLICY}\n${BAR_OFF_IN_APP}`);
    installClaudePlugin(fx.home, "bar@m1", []);
    const dir = checkout("acme");
    await run(argv.map((a) => (a === "<dir>" ? dir : a)), { ...fx.deps, cwd: dir });
    expect(JSON.parse(readFileSync(join(dir, ".claude/settings.local.json"), "utf8"))).toEqual({ enabledPlugins: { "bar@m1": false } });
    const state = JSON.parse(readFileSync(join(fx.home, ".config/enplace/owned.json"), "utf8")) as { keys: Record<string, string> };
    expect(JSON.parse(state.keys["seen:github.com/acme/app"]!)).toEqual({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" });
    const ws = (await loadWorkspace(fx.deps)) as Workspace;
    expect(ws.repos).toContainEqual({ identity: "github.com/acme/app", names: ["app"] });
  });

  it.each([
    ["a timer or watcher sync started in a checkout", ["hook", "sync"], false],
    ["an agent-hook sync whose checkout is the home directory", ["hook", "sync", "--checkout", "<home>"], true],
  ])("%s does not render or record it", async (_n, argv, atHome) => {
    fx.restore();
    start(`${BASE_POLICY}\n${BAR_OFF_IN_APP}`);
    installClaudePlugin(fx.home, "bar@m1", []);
    const dir = atHome ? fx.home : checkout("acme");
    if (atHome) {
      git(dir, "init", "-q", "-b", "main");
      git(dir, "remote", "add", "origin", "git@github.com:acme/app.git");
    }
    await run(argv.map((a) => (a === "<home>" ? dir : a)), { ...fx.deps, cwd: dir });
    expect(existsSync(join(dir, ".claude/settings.local.json"))).toBe(false);
    const state = JSON.parse(readFileSync(join(fx.home, ".config/enplace/owned.json"), "utf8")) as { keys: Record<string, string> };
    expect(state.keys["seen:github.com/acme/app"]).toBeUndefined();
  });

  const appSkill = BASE_POLICY.replace("[skills]\n", '[skills]\ngrill-with-docs = { repos = ["github.com/acme/app"] }\n');
  const hooked = (dir: string) => existsSync(join(dir, ".git/hooks/post-checkout"));

  it("a full sync keeps the links a session sync placed in a checkout outside the search roots, and neither installs a git hook there", async () => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    const link = join(dir, ".claude/skills/grill-with-docs");
    await run(["hook", "sync", "--checkout", dir], { ...fx.deps, cwd: dir });
    expect(existsSync(link)).toBe(true);
    expect(hooked(dir)).toBe(false);
    await run(["hook", "sync"], fx.deps);
    expect(existsSync(link)).toBe(true);
    expect(hooked(dir)).toBe(false);
    expect(hooked(fx.billing)).toBe(true);
  });

  const seenAt = (dir: string) =>
    writeFileSync(join(fx.home, ".config/enplace/owned.json"), JSON.stringify({ keys: { "seen:github.com/acme/app": JSON.stringify({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" }) } }));

  it("a command's own sync renders a new repo entry into a recorded checkout", async () => {
    const dir = checkout("acme");
    seenAt(dir);
    expect(json((await cmd("give", "skill:grill-with-docs", "--repo", dir, "--yes", "--json")).stdout).status).toBe("applied");
    expect(existsSync(join(dir, ".claude/skills/grill-with-docs"))).toBe(true);
    expect(hooked(dir)).toBe(false);
  });

  it.each([
    ["no longer exists", (dir: string) => join(dir, "gone")],
    ["has another origin", (dir: string) => (git(dir, "remote", "set-url", "origin", "git@github.com:other/app.git"), dir)],
  ])("a full sync skips a recorded checkout that %s", async (_n, move) => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    seenAt(move(dir));
    await run(["hook", "sync"], fx.deps);
    expect(existsSync(join(dir, ".claude/skills/grill-with-docs"))).toBe(false);
  });

  it("a full sync keeps the links in a recorded checkout git cannot read, and reports it", async () => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    const link = join(dir, ".claude/skills/grill-with-docs");
    await run(["hook", "sync", "--checkout", dir], { ...fx.deps, cwd: dir });
    expect(existsSync(link)).toBe(true);
    appendFileSync(join(dir, ".git/config"), "\n[broken\n");
    const out = json((await cmd("sync", "--json")).stdout);
    expect(existsSync(link)).toBe(true);
    expect(out.needs_you).toContainEqual(expect.objectContaining({ reason_code: "checkout_unreadable" }));
  });

  it("reports a skill folder checked out as a file and links nothing into it", async () => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude/skills"), "../.agents/skills");
    const out = json((await run(["sync", "--here", "--json"], { ...fx.deps, cwd: dir })).stdout);
    expect(readFileSync(join(dir, ".claude/skills"), "utf8")).toBe("../.agents/skills");
    expect(out.needs_you).toContainEqual(expect.objectContaining({ reason_code: "skill_root_not_folder" }));
    expect(out.needs_you.map((n) => n.reason_code)).not.toContain("link_failed");
  });

  it("reports a skill folder it cannot read and still syncs the rest of the checkout", async () => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    symlinkSync("skills", join(dir, ".claude/skills"));
    const out = json((await run(["sync", "--here", "--json"], { ...fx.deps, cwd: dir })).stdout);
    expect(out.needs_you).toContainEqual(expect.objectContaining({ reason_code: "skill_root_unreadable" }));
    expect(out.needs_you.map((n) => n.reason_code)).not.toContain("command_failed");
    const status = json((await run(["status", "--json"], { ...fx.deps, cwd: dir })).stdout);
    expect(status.needs_you.map((n) => n.reason_code)).not.toContain("status_failed");
  });

  it("a dry run plans the recorded checkouts a sync renders, and not a home directory", async () => {
    fx.restore();
    start(appSkill.replace('to-spec = { repos = ["billing"] }', 'to-spec = { repos = ["billing", "github.com/acme/home"] }'));
    const dir = checkout("acme");
    seenAt(dir);
    git(fx.home, "init", "-q", "-b", "main");
    git(fx.home, "remote", "add", "origin", "git@github.com:acme/home.git");
    const scopes = json((await run(["sync", "--dry-run", "--json"], fx.deps)).stdout).effect.map((e) => e.scope);
    expect(scopes).toContain("repo:github.com/acme/app");
    expect(scopes).not.toContain("repo:github.com/acme/home");
  });

  it("skips a malformed seen record and keeps the others", async () => {
    const dir = checkout("acme");
    const keys = { "seen:github.com/bad/app": "{", "seen:github.com/acme/app": JSON.stringify({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" }) };
    writeFileSync(join(fx.home, ".config/enplace/owned.json"), JSON.stringify({ keys }));
    const ws = (await loadWorkspace(fx.deps)) as Workspace;
    expect(ws.repos).toContainEqual({ identity: "github.com/acme/app", names: ["app"] });
  });

  const twoApps = (groups = "") => {
    if (groups) {
      fx.restore();
      start(BASE_POLICY.replace("[groups]\n", `[groups]\n${groups}\n`));
    }
    const dirs = { acme: checkout("acme"), other: checkout("other") };
    const seen = (dir: string) => JSON.stringify({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" });
    writeFileSync(join(fx.home, ".config/enplace/owned.json"), JSON.stringify({ keys: { "seen:github.com/acme/app": seen(dirs.acme), "seen:github.com/other/app": seen(dirs.other) } }));
    return dirs;
  };

  it.each([
    ["no group has the name", "", "ambiguous_repo", "github.com/acme/app and github.com/other/app"],
    ["a group has the exact name", 'app = ["github.com/acme/app"]', null, '{ agents = ["codex"], repos = { except = ["app"] } }'],
  ])("when two repos share a folder name and %s", async (_n, groups, refusal, text) => {
    twoApps(groups);
    const head = git(fx.bare, "rev-parse", "main");
    const out = json((await deny("app")).stdout);
    if (refusal) {
      expect(out.needs_you[0]!.reason_code).toBe(refusal);
      expect(out.unchanged[0]!.reason).toContain(text);
      return expect(commits(head)).toBe("0");
    }
    expect(out.status).toBe("applied");
    expect(git(fx.bare, "show", out.commit, "--", "enplace.toml")).toContain(text);
  });

  it("a URL or path picks one of two repos that share a folder name", async () => {
    const { acme } = twoApps();
    expect(json((await deny("https://github.com/other/app.git")).stdout).status).toBe("applied");
    expect(json((await deny(acme)).stdout).status).toBe("applied");
    expect(fx.remotePolicy()).toContain('{ agents = ["codex"], repos = { except = ["github.com/other/app", "github.com/acme/app"] } }');
  });
});

describe("a deny that takes the last scope out of an entry", () => {
  beforeEach(() => start(BASE_POLICY));

  it("keeps the entry, off for every agent", async () => {
    const r = await cmd("deny", "skill:to-spec", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBeLessThan(2);
    expect(fx.remotePolicy()).toContain("to-spec = { agents = [] }");
  });
});

describe("items a repo ships", () => {
  const TEAM = `device = "macbook"\n\n[external."repo-skills:github.com/friend/side-project"]\nowner    = "repo team"\nagents   = ["codex", "pi"]\nscope    = "repo:github.com/friend/side-project"\nprovides = ["skill:pr", "skill:executing-plans"]\ncontrol  = "none"\n`;
  const copy = () => (parse(fx.remotePolicy()) as { skills: Record<string, { repo_copy?: unknown }> }).skills.pr?.repo_copy;

  it("give --repo-copy, only and deny edit repo_copy, and fmt keeps it as written", async () => {
    start(BASE_POLICY, { "devices/macbook.toml": TEAM });
    expect((await cmd("give", "skill:pr", "--agent", "pi", "--agent", "codex", "--repo", "side-project", "--repo-copy", "--yes")).code).toBeLessThan(2);
    expect(copy()).toEqual({ agents: ["pi", "codex"], repos: ["side-project"] });
    expect((await cmd("only", "skill:pr", "--agent", "pi", "--agent", "claude", "--yes")).code).toBeLessThan(2);
    expect(copy()).toEqual({ agents: ["pi"], repos: ["side-project"] });
    await cmd("fmt", "--yes");
    expect(copy()).toEqual({ agents: ["pi"], repos: ["side-project"] });
    expect(json((await cmd("fmt", "--json")).stdout).status).toBe("no_change");
    expect((await cmd("deny", "skill:pr", "--agent", "pi", "--repo", "side-project", "--yes")).code).toBeLessThan(2);
    expect(copy()).toBeUndefined();
  }, 180_000);

  it("deny applies to a skill only a repo ships, and --repo-copy is refused for it", async () => {
    start(BASE_POLICY, { "devices/macbook.toml": TEAM });
    const r = await cmd("deny", "skill:executing-plans", "--agent", "codex", "--repo", "side-project", "--yes", "--json");
    expect(r.code).toBeLessThan(2);
    expect(fx.remotePolicy()).toMatch(/^executing-plans = /m);
    const refused = await cmd("give", "skill:executing-plans", "--repo", "side-project", "--repo-copy", "--json");
    expect(json(refused.stdout).needs_you[0]!.reason_code).toBe("repo_copy_not_applicable");
  }, 180_000);
});
