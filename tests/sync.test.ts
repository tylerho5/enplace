import { rename as fsRename } from "node:fs/promises";
import { chmodSync, cpSync, symlinkSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../src/exec.js";
import { exitCode, renderJson, renderText } from "../src/output.js";
import { ensureIgnore, machineId } from "../src/repo.js";
import type { Workspace } from "../src/commands/common.js";
import { trends } from "../src/dashboard/health.js";
import { log, readJournal } from "../src/journal.js";
import { treeHash, withStamp } from "../src/render/exports.js";
import { status } from "../src/status.js";
import { sync, type SyncDeps } from "../src/sync.js";
import { denyPublickey, git, tempDir } from "./helpers/git.js";
import { makeUpstream } from "./helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
const hooks = vi.hoisted(() => ({
  afterAdopt: undefined as (() => void) | undefined,
  duringAdopt: undefined as (() => void) | undefined,
  afterRefresh: undefined as (() => void) | undefined,
}));

vi.mock("../src/sources/catalog.js", async (orig) => {
  const actual = await orig<typeof import("../src/sources/catalog.js")>();
  return {
    ...actual,
    refreshSources: async (...args: Parameters<typeof actual.refreshSources>) => {
      const r = await actual.refreshSources(...args);
      const hook = hooks.afterRefresh;
      if (hook && r.moves.length) {
        hooks.afterRefresh = undefined;
        hook();
      }
      return r;
    },
  };
});

vi.mock("../src/intake.js", async (orig) => {
  const actual = await orig<typeof import("../src/intake.js")>();
  return {
    ...actual,
    adopt: async (...args: Parameters<typeof actual.adopt>) => {
      const [candidate, repo, text, opts = {}] = args;
      const during = hooks.duringAdopt;
      // The first move of a user skill into the library is the widest window between sync's check and adopt's write.
      const rename = during && candidate.kind === "adopt" && candidate.name.endsWith("-skill")
        ? async (from: string, to: string) => {
          if (hooks.duringAdopt) {
            hooks.duringAdopt = undefined;
            during();
          }
          await fsRename(from, to);
        }
        : undefined;
      const r = await actual.adopt(candidate, repo, text, rename ? { ...opts, rename } : opts);
      const hook = hooks.afterAdopt;
      // The bundled skill is adopted through the same function; only a user skill triggers the hook.
      if (hook && r.changed.some((c) => c.operation === "adopt" && c.item.endsWith("-skill"))) {
        hooks.afterAdopt = undefined;
        hook();
      }
      return r;
    },
  };
});
let root: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const later = () => new Date(Date.now() + 11 * 60_000);
const okRunner: Runner = async () => ({ status: 0, stdout: "", stderr: "" });

function remote(policy = "# policy\n", files: Record<string, string> = {}, ignore = true): string {
  const bare = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  writeFileSync(join(seed, "enplace.toml"), policy);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, rel)), { recursive: true });
    writeFileSync(join(seed, rel), body);
  }
  if (ignore) ensureIgnore(seed);
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=s", "-c", "user.email=s@example.com", "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");
  return bare;
}

interface Dev {
  name: string;
  home: string;
  clone: string;
  use: () => void;
  deps: (extra?: Partial<SyncDeps>) => SyncDeps;
}

function device(name: string, bare: string, searchRoots: string[] = []): Dev {
  const home = join(root, `home-${name}`);
  const clone = join(home, "skills");
  mkdirSync(home, { recursive: true });
  git(root, "clone", "-q", bare, clone);
  git(clone, "config", "user.name", name);
  git(clone, "config", "user.email", `${name}@example.com`);
  const cfg = join(home, ".config/enplace");
  mkdirSync(cfg, { recursive: true });
  const roots = searchRoots.map((r) => JSON.stringify(r)).join(", ");
  writeFileSync(join(cfg, "device.toml"), `device = "${name}"\nrepo = ${JSON.stringify(clone)}\nsearch_roots = [${roots}]\n`);
  const use = () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    Object.assign(process.env, {
      HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    });
  };
  const deps = (extra: Partial<SyncDeps> = {}): SyncDeps => ({
    run: okRunner, clock: later, cwd: home, env: process.env, getSecret: async () => null, setSecret: async () => undefined,
    managedSettingsFile: join(home, "managed-settings.json"), ...extra,
  });
  return { name, home, clone, use, deps };
}

function skillFolder(dir: string, name: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
}

const DEMO_EVERYWHERE = `[mcp.demo]\ncommand = "demo"\n`;

const linkTarget = (p: string) => (lstatSync(p).isSymbolicLink() ? realpathSync(p) : null);

describe("sync", () => {
  it("end-to-end: Mac clone adopts a skill, second clone renders it after pull", async () => {
    const bare = remote();
    const a = device("a", bare);
    const b = device("b", bare);

    a.use();
    skillFolder(join(a.home, ".claude/skills"), "mcp-builder");
    const ra = await sync({ scope: "all", quiet: false }, a.deps());
    expect(ra.changed.map((c) => c.operation)).toContain("adopt");
    expect(ra.pushed).toBe(true);
    expect(ra.stages).toMatchObject({ pull: "done", intake: "done", commit: "done", render: "done" });
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).toContain("mcp-builder/SKILL.md");
    expect(linkTarget(join(a.home, ".agents/skills/mcp-builder"))).toBe(realpathSync(join(a.clone, "mcp-builder")));
    expect(ra.changedText).toMatch(/^Pulled 0 commits\. Adopted 2 skills\. Captured 0 changes\. Rendered \d+ files?\. Pushed 1 commit\.$/);

    b.use();
    const rb = await sync({ scope: "all", quiet: false }, b.deps());
    expect(rb.changedText).toMatch(/^Pulled 1 commit\./);
    for (const dir of [".agents/skills", ".claude/skills"]) {
      expect(linkTarget(join(b.home, dir, "mcp-builder"))).toBe(realpathSync(join(b.clone, "mcp-builder")));
    }
    expect(rb.effect.some((e) => e.item === "skill:mcp-builder" && e.agent === "pi" && e.after === "linked")).toBe(true);
  });

  it("adopts a skill from a symlinked ~/.claude and keeps its link-back", async () => {
    const bare = remote();
    const a = device("a", bare);
    a.use();
    mkdirSync(join(root, "dotfiles/claude/skills"), { recursive: true });
    symlinkSync(join(root, "dotfiles/claude"), join(a.home, ".claude"));
    skillFolder(join(a.home, ".claude/skills"), "fresh");
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.changed.map((c) => c.operation)).not.toContain("unlink");
    expect(linkTarget(join(a.home, ".claude/skills/fresh"))).toBe(realpathSync(join(a.clone, "fresh")));
    expect((await sync({ scope: "all", quiet: false }, a.deps())).status).toBe("no_change");
  });

  it("renders the rest of the policy when it names a skill the library lacks", async () => {
    const bare = remote("[skills]\ngone = {}\npr = {}\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = device("a", bare);
    a.use();
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    const codes = r.needsYou.map((n) => n.reason_code);
    expect(codes).toContain("skill_missing");
    expect(codes).not.toContain("policy_invalid");
    expect(r.stages).toMatchObject({ render: "done", commit: "not_run" });
    expect(linkTarget(join(a.home, ".agents/skills/pr"))).toBe(realpathSync(join(a.clone, "pr")));
  });

  it("second sync reports no change", async () => {
    const bare = remote();
    const a = device("a", bare);
    const b = device("b", bare);
    a.use();
    skillFolder(join(a.home, ".claude/skills"), "mcp-builder");
    await sync({ scope: "all", quiet: false }, a.deps());
    b.use();
    await sync({ scope: "all", quiet: false }, b.deps());

    for (const d of [a, b]) {
      d.use();
      const head = git(d.clone, "rev-parse", "HEAD");
      const r = await sync({ scope: "all", quiet: true }, d.deps());
      expect(r.status).toBe("no_change");
      expect(r.changed).toEqual([]);
      expect(r.needsYou).toEqual([]);
      expect(exitCode(r)).toBe(0);
      expect(r.changedText).toBe("Pulled 0 commits. Adopted 0 skills. Captured 0 changes. Rendered 0 files. Pushed 0 commits.");
      expect(git(d.clone, "rev-parse", "HEAD")).toBe(head);
    }
  });

  it.each([
    ["not a repo", "cwd_not_repo"],
    ["offline", "pull_offline"],
    ["missing device.toml", "device_missing"],
  ])("%s → exit 0 and a status note", async (situation, code) => {
    const bare = remote();
    const a = device("a", bare);
    a.use();
    const extra: Partial<SyncDeps> = {};
    const cfg = join(a.home, ".config/enplace");
    if (situation === "not a repo") {
      extra.cwd = join(root, "plain");
      mkdirSync(extra.cwd);
    }
    if (situation === "offline") git(a.clone, "remote", "set-url", "origin", "http://127.0.0.1:9/x.git");
    if (situation === "missing device.toml") rmSync(join(cfg, "device.toml"));

    const r = await sync({ scope: situation === "not a repo" ? "here" : "all", quiet: true }, a.deps(extra));
    expect(exitCode(r)).toBe(0);
    expect(r.unchanged.map((u) => u.reason_code)).toContain(code);
  });

  it("keeps the previous placement when discovery fails and retries on the next sync", async () => {
    const project = join(root, "project");
    const a = device("a", remote(), [project]);
    a.use();
    git(root, "init", "-q", project);
    const config = join(project, ".git/config");
    const good = readFileSync(config);
    writeFileSync(config, "[invalid\n");
    skillFolder(join(a.home, ".claude/skills"), "demo");
    const failed = await sync({ scope: "all", quiet: true }, a.deps());
    expect(failed.needsYou.map((n) => n.reason_code)).toContain("discovery_failed");
    expect(failed.stages).toMatchObject({ capture: "not_run", render: "not_run" });
    expect(lstatSync(join(a.home, ".claude/skills/demo")).isDirectory()).toBe(true);
    writeFileSync(config, good);
    const retried = await sync({ scope: "all", quiet: true }, a.deps());
    expect(retried.stages.render).toBe("done");
    expect(linkTarget(join(a.home, ".claude/skills/demo"))).toBe(realpathSync(join(a.clone, "demo")));
  });

  it("a sync skipped on a held lock is refused, says nothing was checked and marks the JSON", async () => {
    const a = device("a", remote());
    a.use();
    const pid = process.ppid;
    writeFileSync(join(a.home, ".config/enplace/device.toml"), `device = "a"
repo = ${JSON.stringify(a.clone)}
search_roots = []
`);
    writeFileSync(join(a.home, ".config/enplace/sync.lock"), JSON.stringify({ pid, machine: machineId(), at: Date.now(), owner: "other" }));

    const r = await sync({ scope: "all", quiet: false }, a.deps({ lockWaitMs: 300 }));
    expect(renderText(r)).toBe(`Sync skipped. Another enplace sync (pid ${pid}) holds the lock, so nothing was checked or changed.
`);
    expect(JSON.parse(renderJson(r)).skipped).toEqual({ reason_code: "sync_busy", reason: expect.stringContaining(`pid ${pid}`), pid });
    expect(r.status).toBe("refused");
    expect(exitCode(r)).toBe(2);
  });

  it.each([
    ["a local commit to push", "push_auth", true],
    ["nothing to push", "fetch_failed", false],
  ])("a denied ssh key with %s is %s under Needs you, not offline", async (_n, code, ahead) => {
    const bare = remote();
    const a = device("a", bare);
    a.use();
    if (ahead) {
      writeFileSync(join(a.clone, "enplace.toml"), "# edited\n");
      git(a.clone, "commit", "-qam", "edit");
    }
    denyPublickey(root, a.clone);
    const r = await sync({ scope: "all", quiet: true }, a.deps());
    expect(exitCode(r)).toBe(1);
    expect(r.stages.pull).toBe("failed");
    expect(r.needsYou.map((n) => n.reason_code)).toEqual([code]);
    expect(r.needsYou[0]!.action).toMatch(/fix git access to origin/);
    expect(r.unchanged.map((u) => u.reason_code)).not.toContain("push_pending");
    expect(r.unchanged.map((u) => u.reason_code)).not.toContain("pull_offline");
    const after = await status(a.deps());
    expect(after.needsYou.map((n) => n.reason_code)).toContain("fetch_failed");
  });

  it("a thrown adapter error leaves last good state and is reported, other agents still render", async () => {
    const bare = remote(DEMO_EVERYWHERE);
    const a = device("a", bare);
    a.use();
    const run: Runner = async (cmd, args) => {
      if (cmd === "claude" && args[1] === "add-json") throw new Error("adapter exploded");
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));
    expect(r.stages.render).toBe("failed");
    expect(r.needsYou.some((n) => n.reason_code === "render_failed" && n.agent === "claude")).toBe(true);
    expect(JSON.parse(readFileSync(join(a.home, ".pi/agent/mcp-adapter.json"), "utf8")).mcpServers.demo.command).toBe("demo");
    expect(readFileSync(join(a.home, ".codex/config.toml"), "utf8")).toContain("[mcp_servers.demo]");
    expect(existsSync(join(a.home, ".claude.json"))).toBe(false);
    const state = JSON.parse(readFileSync(join(a.home, ".config/enplace/owned.json"), "utf8"));
    expect(JSON.stringify(state)).not.toContain("claude:user");
    const events = readFileSync(join(a.home, ".config/enplace/journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; reason_code: string | null });
    expect(events.filter((e) => e.event === "sync").map((e) => e.reason_code)).toEqual(["render_failed"]);
  });

  it("journals the reason on the sync event when a clean pull brings a policy that does not parse, and Health counts the run failed", async () => {
    const bare = remote("this is = not [ valid\n");
    const a = device("a", bare);
    a.use();
    const r = await sync({ scope: "all", quiet: true }, a.deps());
    expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_invalid");
    const runs = readJournal().filter((e) => e.event === "sync");
    expect(runs).toEqual([expect.objectContaining({ before: "ok", reason_code: "policy_invalid" })]);
    const t = trends({ device: { device: "a" } } as unknown as Workspace, 7, later());
    expect(t.totals).toMatchObject({ syncRuns: 1, syncFailed: 1, lastOkSync: null });
  }, 60_000);

  it.each([
    ["needs a newer version", `min_version = "999.0.0"\nnew_key = 1\n`, /the policy needs enplace 999\.0\.0 or later, this device runs [\d.]+; update enplace on this device/],
    ["has an unknown key", `agent = ["pi"]\n`, /unknown key agent in the top level; allowed keys: .*did you mean agents/],
  ])("refuses a pulled policy that %s, with the reason, and changes nothing", async (_n, policy, reason) => {
    const bare = remote(policy);
    const a = device("a", bare);
    a.use();
    const r = await sync({ scope: "all", quiet: true }, a.deps());
    expect(r.needsYou).toEqual([expect.objectContaining({ reason_code: "policy_invalid", action: expect.stringMatching(reason) })]);
    expect(r.changed).toEqual([]);
    expect(r.pushed).toBeFalsy();
    const s = await status(a.deps());
    expect(s.needsYou).toEqual([expect.objectContaining({ reason_code: "policy_invalid", action: expect.stringMatching(reason) })]);
  }, 60_000);

  it("journals the commit stage as failed when the run's own push is refused, and Health counts that run failed", async () => {
    const bare = remote();
    writeFileSync(join(bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bare, "hooks", "pre-receive"), 0o755);
    const a = device("a", bare);
    a.use();
    skillFolder(join(a.home, ".claude/skills"), "mcp-builder");
    const r = await sync({ scope: "all", quiet: true }, a.deps());
    expect(r.pushed).toBe(false);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("push_rejected");
    const events = readJournal();
    expect(events.filter((e) => e.event === "sync").map((e) => e.reason_code)).toEqual(["commit_failed"]);
    expect(events.filter((e) => e.event === "push_rejected")).toHaveLength(1);
    const t = trends({ device: { device: "a" } } as unknown as Workspace, 7, later());
    expect(t.totals).toMatchObject({ syncRuns: 1, syncFailed: 1, pushesRefused: 1, lastOkSync: null });
  }, 60_000);

  it("commits its own earlier edits once the git identity is set, and calls a failed stage failed", async () => {
    const bare = remote();
    const a = device("a", bare);
    a.use();
    git(a.clone, "config", "--unset", "user.name");
    git(a.clone, "config", "--unset", "user.email");
    skillFolder(join(a.home, ".claude/skills"), "mcp-builder");
    const first = await sync({ scope: "all", quiet: false }, a.deps());
    expect(first.needsYou.map((n) => n.reason_code)).toContain("uncommitted_sync_edits");
    expect(first.needsYou.find((n) => n.reason_code === "uncommitted_sync_edits")!.action).toMatch(/user\.name/);
    expect(first.changedText).toMatch(/Push failed\.$/);
    const pending = await status(a.deps());
    expect(pending.needsYou.map((n) => n.reason_code)).toContain("uncommitted_sync_edits");
    expect(pending.needsYou.map((n) => n.reason_code)).not.toContain("dirty_clone");

    git(a.clone, "config", "user.name", "a");
    git(a.clone, "config", "user.email", "a@example.com");
    const second = await sync({ scope: "all", quiet: false }, a.deps());
    expect(second.needsYou).toEqual([]);
    expect(second.pushed).toBe(true);
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).toContain("mcp-builder/SKILL.md");
    expect(git(a.clone, "status", "--porcelain")).toBe("");
  });

  it.each([
    ["a settled edit inside a library skill", "pr/notes.md", later, true, [] as string[], [] as string[]],
    ["a fresh edit inside a library skill", "pr/notes.md", () => new Date(), false, [] as string[], ["skill_edits_settling"]],
    ["a symlink inside a library skill", "pr/link", later, false, ["dirty_clone"], [] as string[]],
    ["a hand edit to enplace.toml", "enplace.toml", later, false, ["dirty_clone"], [] as string[]],
  ])("auto-commits %s only when R40 allows it", async (_n, rel, clock, committed, needsCodes, unchangedCodes) => {
    const bare = remote("# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = device("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    const file = join(a.clone, rel);
    if (rel.endsWith("link")) symlinkSync(a.home, file);
    else writeFileSync(file, `${existsSync(file) ? readFileSync(file, "utf8") : ""}# mine\n`);
    const r = await sync({ scope: "all", quiet: false }, a.deps({ clock }));
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(needsCodes);
    for (const code of unchangedCodes) expect(r.unchanged.map((u) => u.reason_code)).toContain(code);
    expect(git(bare, "ls-tree", "-r", "--name-only", "main").includes("pr/notes.md")).toBe(committed);
    if (committed) expect(r.stages.intake).toBe("done");
  });

  it("Finder and Python droppings in the library neither park sync nor get committed", async () => {
    const bare = remote("# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" }, false);
    const a = device("a", bare);
    a.use();
    writeFileSync(join(a.clone, ".DS_Store"), "x");
    writeFileSync(join(a.clone, "pr/.DS_Store"), "x");
    mkdirSync(join(a.clone, "pr/__pycache__"));
    writeFileSync(join(a.clone, "pr/__pycache__/m.cpython-312.pyc"), "x");
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.needsYou).toEqual([]);
    expect(r.stages).toMatchObject({ intake: "done", capture: "done", commit: "done" });
    const tree = git(bare, "ls-tree", "-r", "--name-only", "main");
    expect(tree).toContain(".gitignore");
    expect(tree).not.toMatch(/DS_Store|__pycache__/);
    expect(git(a.clone, "status", "--porcelain")).toBe("");
    expect((await sync({ scope: "all", quiet: false }, a.deps())).status).toBe("no_change");
  });

  it.each([
    ["dirty", "dirty_clone"],
    ["diverged", "diverged_clone"],
    ["flagged", "flagged_clone"],
  ])("a %s clone skips the write stages, renders, and keeps a native removal for the next capture", async (kind, code) => {
    const bare = remote(DEMO_EVERYWHERE);
    const a = device("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    writeFileSync(piFile, JSON.stringify({ mcpServers: {} }));
    writeFileSync(join(a.clone, "enplace.toml"), `${DEMO_EVERYWHERE}# mine\n`);
    if (kind === "flagged") git(a.clone, "update-index", "--skip-worktree", "enplace.toml");
    if (kind !== "dirty") {
      if (kind === "diverged") git(a.clone, "commit", "-qam", "hand edit");
      const other = device("b", bare);
      writeFileSync(join(other.clone, "enplace.toml"), `${DEMO_EVERYWHERE}# theirs\n`);
      git(other.clone, "commit", "-qam", "other edit");
      git(other.clone, "push", "-q");
      a.use();
    }
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.stages).toMatchObject({ intake: "not_run", capture: "not_run", external: "not_run", commit: "not_run", render: "done" });
    expect(r.needsYou.map((n) => n.reason_code)).toEqual([code]);
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers).toEqual({});

    if (kind === "flagged") git(a.clone, "update-index", "--no-skip-worktree", "enplace.toml");
    git(a.clone, "reset", "-q", "--hard", kind === "dirty" ? "HEAD" : "origin/main");
    await sync({ scope: "all", quiet: false }, a.deps());
    expect(readFileSync(join(a.clone, "enplace.toml"), "utf8")).not.toMatch(/deny =/);
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers).toEqual({});
  });

  it("restore brings back a server an agent removed on this device, and only that one", async () => {
    const bare = remote(DEMO_EVERYWHERE);
    const a = device("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    writeFileSync(piFile, JSON.stringify({ mcpServers: {} }));
    await sync({ scope: "all", quiet: false }, a.deps());
    await sync({ scope: "all", quiet: false }, a.deps());
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers).toEqual({});
    await sync({ scope: "all", quiet: false, restore: { names: ["other"] } }, a.deps());
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers).toEqual({});
    await sync({ scope: "all", quiet: false, restore: { names: ["demo"] } }, a.deps());
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers.demo).toBeDefined();
  });

  it("a dirty clone with an unreadable policy does not claim it rendered", async () => {
    const bare = remote(DEMO_EVERYWHERE);
    const a = device("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    rmSync(join(a.clone, "enplace.toml"));
    mkdirSync(join(a.clone, "enplace.toml"));
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.stages.render).not.toBe("done");
    const actions = r.needsYou.filter((n) => n.reason_code === "dirty_clone").map((n) => n.action);
    expect(actions).toHaveLength(1);
    expect(actions[0]).not.toMatch(/rendered/);
    expect(actions[0]).toMatch(/did not render, pull or push/);
  });

  it("after capturing a removal from the Codex region, a later give still reaches Codex", async () => {
    const policy = `[mcp.datadog]\ncommand = "datadog-mcp"\n\n[mcp.exa]\ncommand = "exa-mcp"\n`;
    const bare = remote(policy);
    const a = device("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    const cfg = join(a.home, ".codex/config.toml");
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace(/\[mcp_servers\.exa\]\ncommand = "exa-mcp"\n\n?/, ""));
    await sync({ scope: "all", quiet: false }, a.deps());
    const next = readFileSync(join(a.clone, "enplace.toml"), "utf8") + '\n[mcp.ctx]\ncommand = "ctx-mcp"\n';
    writeFileSync(join(a.clone, "enplace.toml"), next);
    git(a.clone, "commit", "-qam", "ctx");
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.needsYou.map((n) => n.reason_code)).not.toContain("hand_edited");
    expect(readFileSync(cfg, "utf8")).toContain("[mcp_servers.ctx]");
  });

  it("rebases its own offline commit onto a commit another device pushed meanwhile", async () => {
    const bare = remote();
    const a = device("a", bare);
    const b = device("b", bare);
    a.use();
    git(a.clone, "remote", "set-url", "origin", "http://127.0.0.1:9/x.git");
    skillFolder(join(a.home, ".claude/skills"), "mcp-builder");
    expect((await sync({ scope: "all", quiet: false }, a.deps())).pushed).toBe(false);
    writeFileSync(join(b.clone, "README.md"), "notes\n");
    git(b.clone, "add", "README.md");
    git(b.clone, "commit", "-qm", "readme");
    git(b.clone, "push", "-q");

    git(a.clone, "remote", "set-url", "origin", bare);
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.needsYou).toEqual([]);
    expect(r.pushed).toBe(true);
    const tree = git(bare, "ls-tree", "-r", "--name-only", "main");
    expect(tree).toContain("mcp-builder/SKILL.md");
    expect(tree).toContain("README.md");
  });

  it("adopts a native server written with ~/ without rewriting it", async () => {
    const bare = remote("");
    const a = device("a", bare);
    a.use();
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    mkdirSync(dirname(piFile), { recursive: true });
    const native = JSON.stringify({ mcpServers: { fresh: { command: "~/bin/srv", args: ["--root=~/data"] } } });
    writeFileSync(piFile, native);
    await sync({ scope: "all", quiet: false }, a.deps());
    expect(readFileSync(join(a.clone, "enplace.toml"), "utf8")).toContain('command = "{home}/bin/srv"');
    expect(readFileSync(piFile, "utf8")).toBe(native);
  });

  it("keeps a just-captured server when the policy write fails", async () => {
    const bare = remote("");
    const a = device("a", bare);
    a.use();
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    mkdirSync(dirname(piFile), { recursive: true });
    writeFileSync(piFile, JSON.stringify({ mcpServers: { fresh: { command: "fresh" } } }));
    chmodSync(a.clone, 0o555);
    try {
      const r = await sync({ scope: "all", quiet: false }, a.deps());
      expect(r.stages.capture).toBe("failed");
    } finally {
      chmodSync(a.clone, 0o755);
    }
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers.fresh.command).toBe("fresh");
  });

  it("reports a harness definition that differs from the policy once", async () => {
    const bare = remote(DEMO_EVERYWHERE);
    const a = device("a", bare);
    a.use();
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    mkdirSync(join(a.home, ".pi/agent"), { recursive: true });
    writeFileSync(piFile, JSON.stringify({ mcpServers: { demo: { command: "other" } } }));
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    const conflicts = r.needsYou.filter((n) => n.reason_code === "definition_conflict" && n.action.includes("demo"));
    expect(conflicts).toHaveLength(1);
    expect(r.status).toBe("conflict");
    expect(exitCode(r)).toBe(3);
    expect(JSON.parse(renderJson(r)).needs_you.find((n: { reason_code: string }) => n.reason_code === "definition_conflict").conflict).toEqual({
      item: "mcp:demo", agent: "pi", scope: "user", field: "command", policy_source: "enplace.toml",
      harness_source: `${piFile}:mcpServers`, policy_value: "demo", harness_value: "other",
    });
    expect(r.effect).toContainEqual({ item: "mcp:demo", agent: "pi", scope: "user", layer: "config", before: "command=other", after: "command=other", state: "unchanged" });
    expect(r.next).toEqual(["Resolve the command difference, then run enplace sync."]);
    expect(renderText(r)).toContain("enplace.toml defines command=demo. The Pi config defines command=other. enplace kept both files.");
    expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers.demo.command).toBe("other");
  });

  it.each(["all", "here"] as const)("asks for a Pi approval the first time a project-scope Pi server is written (scope %s)", async (scope) => {
    const bare = remote(`[mcp.demo]\ncommand = "demo"\nrepos = ["github.com/o/r"]\n`);
    const code = join(root, "code");
    const a = device("a", bare, [code]);
    const repo = join(code, "r");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", "git@github.com:o/r.git");
    a.use();
    const first = await sync({ scope, quiet: false }, a.deps({ cwd: repo }));
    expect(existsSync(join(repo, ".pi/mcp-adapter.json"))).toBe(true);
    expect(first.needsYou.filter((n) => n.reason_code === "pi_approval")).toHaveLength(1);
    const second = await sync({ scope, quiet: false }, a.deps({ cwd: repo }));
    expect(second.needsYou.some((n) => n.reason_code === "pi_approval")).toBe(false);
  });

  it.each(["added", "removed"] as const)("renders a recorded checkout's worktrees as they are after the fetch, when one is %s during it", async (change) => {
    const a = device("a", remote(`[mcp.demo]\ncommand = "demo"\nrepos = ["github.com/o/r"]\n`));
    const repo = join(root, "code/r");
    const wt = join(root, "code/r-side");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.name=s", "-c", "user.email=s@example.com", "commit", "-q", "--allow-empty", "-m", "seed");
    git(repo, "remote", "add", "origin", "git@github.com:o/r.git");
    if (change === "removed") git(repo, "worktree", "add", "-q", "--detach", wt);
    a.use();
    await sync({ scope: "here", quiet: true }, a.deps({ cwd: repo }));

    const sh = (p: string) => `'${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
    const script = join(root, "worktree-during-fetch.sh");
    const op = change === "added" ? `add -q --detach ${sh(wt)}` : `remove --force ${sh(wt)}`;
    writeFileSync(script, `git -C ${sh(repo)} worktree ${op} >&2\ngit config --file ${sh(join(a.clone, ".git", "config"))} --unset remote.origin.uploadpack\nexec git upload-pack "$@"\n`);
    git(a.clone, "config", "remote.origin.uploadpack", `sh ${sh(script)}`);

    const r = await sync({ scope: "all", quiet: true }, a.deps());
    expect(existsSync(join(wt, ".pi/mcp-adapter.json"))).toBe(change === "added");
    expect(r.needsYou.filter((n) => n.reason_code === "tracked_check_failed")).toEqual([]);
  });
});

describe("git hooks", () => {
  it("a checkout cloned after install gets the post-checkout hook on the next sync", async () => {
    const code = join(root, "code");
    const a = device("a", remote(), [code]);
    a.use();
    const late = join(code, "late");
    mkdirSync(late, { recursive: true });
    git(late, "init", "-q", "-b", "main");
    const deps = a.deps({ launch: { node: process.execPath, cli: "/opt/enplace/dist/cli.js" } });
    const first = await sync({ scope: "all", quiet: true }, deps);
    const hook = join(late, ".git/hooks/post-checkout");
    expect(readFileSync(hook, "utf8")).toContain("enplace post-checkout");
    expect(first.needsYou.filter((n) => n.reason_code.startsWith("git_hook"))).toEqual([]);
    const before = readFileSync(hook, "utf8");
    await sync({ scope: "all", quiet: true }, deps);
    expect(readFileSync(hook, "utf8")).toBe(before);
  });
});

describe("status and log", () => {
  it("status reports pending work with exit 1, then healthy after sync", async () => {
    const bare = remote("");
    const a = device("a", bare);
    a.use();
    skillFolder(join(a.home, ".claude/skills"), "mcp-builder");
    const before = await status(a.deps());
    expect(exitCode(before)).toBe(1);
    expect(before.changed).toEqual([]);
    expect(existsSync(join(a.clone, "mcp-builder"))).toBe(false);

    await sync({ scope: "all", quiet: true }, a.deps());
    const after = await status(a.deps());
    expect(after.needsYou).toEqual([]);
    expect(exitCode(after)).toBe(0);
  });

  it.each([
    [30 * 60_000, false],
    [2 * 60 * 60_000, true],
  ])("status %d ms after the last successful sync warns: %s", async (gap, warns) => {
    const bare = remote();
    const a = device("a", bare);
    a.use();
    const at = new Date("2026-11-01T12:00:00Z");
    await sync({ scope: "all", quiet: true }, a.deps({ clock: () => at }));
    const r = await status(a.deps({ clock: () => new Date(at.getTime() + gap) }));
    expect(r.needsYou.map((n) => n.reason_code).includes("sync_stale")).toBe(warns);
  });

  it("status reports export drift with its own action", async () => {
    const skillMd = "---\nname: pr\ndescription: d\n---\nbody\n";
    const bare = remote(`[exports]\nr = { pr = "mirror" }\n`, { "pr/SKILL.md": skillMd });
    const code = join(root, "code");
    const a = device("a", bare, [code]);
    a.use();
    const repo = join(code, "r");
    const copy = join(repo, ".agents/skills/pr");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", "git@github.com:o/r.git");
    cpSync(join(a.clone, "pr"), copy, { recursive: true });
    const stamp = `${git(a.clone, "rev-parse", "HEAD")}:${treeHash(join(a.clone, "pr"))}`;
    writeFileSync(join(copy, "SKILL.md"), withStamp(skillMd, stamp) + "edited here\n");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "copy");

    const r = await status(a.deps());
    expect(exitCode(r)).toBe(1);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("export_edited_in_repo");
    expect(r.needsYou.some((n) => n.reason_code === "config_drift")).toBe(false);
    expect(r.effect).toContainEqual(expect.objectContaining({ item: "skill:pr", before: "edited_in_repo" }));
  });

  it("log merges policy commits and journal events, newest first", async () => {
    const bare = remote();
    const a = device("a", bare);
    a.use();
    skillFolder(join(a.home, ".claude/skills"), "mcp-builder");
    const since = new Date(Date.now() - 60_000);
    await sync({ scope: "all", quiet: true }, a.deps());
    const lines = await log({ since });
    expect(lines.some((l) => l.event === "commit" && /sync/.test(l.subject ?? ""))).toBe(true);
    expect(lines.some((l) => l.event === "applied" && l.item === "skill:mcp-builder")).toBe(true);
    const times = lines.map((l) => l.timestamp);
    expect([...times].sort().reverse()).toEqual(times);
    const journal = readFileSync(join(a.home, ".config/enplace/journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(Object.keys(journal[0]).sort()).toEqual(["after", "agent", "before", "event", "item", "layer", "reason_code", "scope", "timestamp"]);
  });
});

describe("sync policy hand edit", () => {
  it("keeps a policy edit made mid-sync after sync read it, and asks the user to sync again", async () => {
    const stale = "# policy\n# 4 \u00b7 External\n";
    const bare = remote(stale);
    const a = device("a", bare);
    a.use();
    const policyFile = join(a.clone, "enplace.toml");
    const edited = "# policy\n# 4 \u00b7 External\n# hand edit\n";
    // The external stage runs a command before it writes the policy, so the edit lands after the read and before the write.
    let runs = 0;
    const run: Runner = async () => {
      if (++runs === 1) writeFileSync(policyFile, edited);
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));

    expect(runs).toBeGreaterThan(0);
    expect(readFileSync(policyFile, "utf8")).toBe(edited);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
  }, 90_000);

  it("skips the render stage after a hand edit, so nothing is rendered from the earlier policy", async () => {
    const bare = remote(`${DEMO_EVERYWHERE}# 4 \u00b7 External\n`);
    const a = device("a", bare);
    a.use();
    const policyFile = join(a.clone, "enplace.toml");
    const edited = `${DEMO_EVERYWHERE}# hand edit\n`;
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    // The external stage runs a command before it strips the stale section, so the edit lands between its read and write.
    let runs = 0;
    const run: Runner = async () => {
      if (++runs === 1) writeFileSync(policyFile, edited);
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));

    expect(runs).toBeGreaterThan(0);
    expect(readFileSync(policyFile, "utf8")).toBe(edited);
    expect(r.stages.render).toBe("not_run");
    expect(existsSync(piFile)).toBe(false);
    expect(r.needsYou.find((n) => n.reason_code === "policy_changed_during_sync")?.action).toContain("skipped rendering");
  }, 90_000);

  it("keeps a hand edit made while a captured server is about to be written to the policy", async () => {
    const bare = remote("# policy\n");
    const a = device("a", bare);
    a.use();
    const policyFile = join(a.clone, "enplace.toml");
    const edited = "# policy\n# hand edit\n";
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    mkdirSync(dirname(piFile), { recursive: true });
    writeFileSync(piFile, JSON.stringify({ mcpServers: { fresh: { command: "npx", args: ["fresh-mcp"], env: { FRESH_TOKEN: "tok_123" } } } }));
    // Capture stores the literal secret before it writes the policy.
    let stored = 0;
    const setSecret = async () => {
      if (++stored === 1) writeFileSync(policyFile, edited);
    };
    const head = git(a.clone, "rev-parse", "HEAD");
    const r = await sync({ scope: "all", quiet: false }, a.deps({ setSecret }));

    expect(stored).toBeGreaterThan(0);
    expect(readFileSync(policyFile, "utf8")).toBe(edited);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
    expect(r.stages.capture).toBe("done");
    expect(r.counts.captured_changes).toBe(0);
    expect(git(a.clone, "diff", "--name-only", `${head}..HEAD`).split("\n")).not.toContain("enplace.toml");
  }, 90_000);

  it("stops adopting skills once a hand edit lands after an adoption", async () => {
    const bare = remote("# policy\n");
    const a = device("a", bare);
    a.use();
    const policyFile = join(a.clone, "enplace.toml");
    const edited = "# policy\n# hand edit\n";
    const skills = join(a.home, ".claude/skills");
    skillFolder(skills, "alpha-skill");
    skillFolder(skills, "beta-skill");
    hooks.afterAdopt = () => writeFileSync(policyFile, edited);
    try {
      const r = await sync({ scope: "all", quiet: false }, a.deps());

      expect(readFileSync(policyFile, "utf8")).toBe(edited);
      expect(r.changed.filter((c) => c.operation === "adopt" && c.item.endsWith("-skill"))).toHaveLength(1);
      expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
      expect(["alpha-skill", "beta-skill"].filter((n) => !lstatSync(join(skills, n)).isSymbolicLink())).toHaveLength(1);
    } finally {
      hooks.afterAdopt = undefined;
    }
  }, 180_000);

  it("leaves a hand edit made after an earlier policy write out of the sync commit", async () => {
    const bare = remote("# policy\n# 4 \u00b7 External\n");
    const a = device("a", bare);
    a.use();
    skillFolder(join(a.home, ".claude/skills"), "demo-skill");
    const policyFile = join(a.clone, "enplace.toml");
    const edited = "# policy\n# hand edit\n[mcp.half";
    // Adoption writes the policy in the intake stage; the first command run belongs to a later stage.
    let runs = 0;
    const run: Runner = async () => {
      if (++runs === 1) writeFileSync(policyFile, edited);
      return { status: 0, stdout: "", stderr: "" };
    };
    const head = git(a.clone, "rev-parse", "HEAD");
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));

    expect(runs).toBeGreaterThan(0);
    expect(readFileSync(policyFile, "utf8")).toBe(edited);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
    expect(git(a.clone, "diff", "--name-only", `${head}..HEAD`).split("\n")).not.toContain("enplace.toml");
    expect(git(bare, "show", "main:enplace.toml")).not.toContain("hand edit");
  }, 180_000);

  it("leaves a hand edit made after the last policy write out of the sync commit and skips rendering", async () => {
    const bare = remote("# policy\n");
    const a = device("a", bare);
    a.use();
    skillFolder(join(a.home, ".claude/skills"), "demo-skill");
    const policyFile = join(a.clone, "enplace.toml");
    const edited = "# policy\n# hand edit\n";
    // Adoption is the only policy write; the edit lands in a later stage that writes nothing to the policy.
    let edits = 0;
    const run: Runner = async () => {
      if (++edits === 1) writeFileSync(policyFile, edited);
      return { status: 0, stdout: "", stderr: "" };
    };
    const head = git(a.clone, "rev-parse", "HEAD");
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));

    expect(edits).toBeGreaterThan(0);
    expect(readFileSync(policyFile, "utf8")).toBe(edited);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
    expect(r.stages.render).toBe("not_run");
    expect(git(a.clone, "diff", "--name-only", `${head}..HEAD`).split("\n")).not.toContain("enplace.toml");
    expect(git(bare, "show", "main:enplace.toml")).not.toContain("hand edit");
  }, 180_000);

  it("keeps a hand edit made while an adopted skill is being moved into the library", async () => {
    const bare = remote("# policy\n");
    const a = device("a", bare);
    a.use();
    const policyFile = join(a.clone, "enplace.toml");
    const edited = "# policy\n# hand edit\n";
    const skills = join(a.home, ".claude/skills");
    skillFolder(skills, "alpha-skill");
    hooks.duringAdopt = () => writeFileSync(policyFile, edited);
    const head = git(a.clone, "rev-parse", "HEAD");
    try {
      const r = await sync({ scope: "all", quiet: false }, a.deps());

      expect(readFileSync(policyFile, "utf8")).toBe(edited);
      expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
      expect(r.changed.some((c) => c.operation === "adopt" && c.item === "skill:alpha-skill")).toBe(false);
      expect(existsSync(join(skills, "alpha-skill/SKILL.md"))).toBe(true);
      expect(existsSync(join(a.clone, "alpha-skill"))).toBe(false);
      expect(r.stages.render).toBe("not_run");
      expect(git(a.clone, "diff", "--name-only", `${head}..HEAD`).split("\n")).not.toContain("enplace.toml");
    } finally {
      hooks.duringAdopt = undefined;
    }
  }, 180_000);

  it("keeps a hand edit made after a followed source pin is read and before it is written", async () => {
    const up = makeUpstream({ "skills/grilling/SKILL.md": "---\nname: grilling\n---\nv1\n" });
    const pinned = up.head();
    const source = (pin: string) => `[sources.matt]\nrepo = ${JSON.stringify(up.url)}\nfollow = true\npin = "${pin}"\npick = ["grilling"]\nmodes = { claude = "flat", codex = "flat", pi = "flat" }\n`;
    const bare = remote(source(pinned));
    const a = device("a", bare);
    a.use();
    await sync({ scope: "all", quiet: true }, a.deps());
    up.commit({ "skills/grilling/SKILL.md": "---\nname: grilling\n---\nv2\n" });
    const policyFile = join(a.clone, "enplace.toml");
    const edited = `${source(pinned)}# hand edit\n`;
    hooks.afterRefresh = () => writeFileSync(policyFile, edited);
    const head = git(a.clone, "rev-parse", "HEAD");
    try {
      const r = await sync({ scope: "all", quiet: false }, a.deps({ clock: later }));

      expect(hooks.afterRefresh).toBeUndefined();
      expect(readFileSync(policyFile, "utf8")).toBe(edited);
      expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
      expect(r.changed.some((c) => c.operation === "source_follow")).toBe(false);
      expect(git(a.clone, "diff", "--name-only", `${head}..HEAD`).split("\n")).not.toContain("enplace.toml");
    } finally {
      hooks.afterRefresh = undefined;
    }
  }, 180_000);

  it("says the policy could not be read, not that it changed, when the file is gone mid-sync", async () => {
    const bare = remote("# policy\n# 4 \u00b7 External\n");
    const a = device("a", bare);
    a.use();
    const policyFile = join(a.clone, "enplace.toml");
    let runs = 0;
    const run: Runner = async () => {
      if (++runs === 1) rmSync(policyFile);
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));

    expect(runs).toBeGreaterThan(0);
    const note = r.needsYou.find((n) => n.reason_code === "policy_changed_during_sync");
    expect(note?.action).toContain("could not be read");
  }, 180_000);
});

describe("a sync told to stop", () => {
  const events = (a: Dev) => readFileSync(join(a.home, ".config/enplace/journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; reason_code: string | null });

  it("stops during the pull stage, runs no later stage, releases the lock and journals why", async () => {
    const a = device("a", remote());
    a.use();
    const dir = tempDir();
    const marker = join(dir, "started");
    const script = join(dir, "slow-ssh.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1"); setTimeout(() => {}, 3000);\n`);
    const fwd = (p: string) => p.replace(/\\/g, "/");
    git(a.clone, "config", "remote.origin.url", "ssh://example.invalid/skills.git");
    git(a.clone, "config", "core.sshCommand", `"${fwd(process.execPath)}" "${fwd(script)}"`);
    const stop = new AbortController();
    const running = sync({ scope: "all", quiet: true }, a.deps({ signal: stop.signal }));
    for (let i = 0; i < 500 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(marker)).toBe(true);
    stop.abort();
    const r = await running;
    expect(r.stages).toMatchObject({ pull: "failed", intake: "not_run", capture: "not_run", external: "not_run", commit: "not_run", render: "not_run" });
    expect(existsSync(join(a.home, ".config/enplace/sync.lock"))).toBe(false);
    expect(events(a).filter((e) => e.event === "sync").map((e) => e.reason_code)).toEqual(["watcher_stopped"]);
  });

  it("does no work and leaves the ownership state unchanged when the signal is already aborted", async () => {
    const a = device("a", remote());
    a.use();
    const stateFile = join(a.home, ".config/enplace/owned.json");
    const proj = join(a.home, "proj");
    mkdirSync(proj, { recursive: true });
    git(proj, "init", "-q");
    git(proj, "remote", "add", "origin", "https://example.com/o/proj.git");
    await sync({ scope: "here", quiet: true }, a.deps({ cwd: proj }));
    const before = readFileSync(stateFile, "utf8");
    expect(before).toContain("seen:");
    const stop = new AbortController();
    stop.abort();
    const r = await sync({ scope: "here", quiet: true }, a.deps({ cwd: proj, signal: stop.signal }));
    expect(r.stages).toMatchObject({ pull: "not_run", intake: "not_run", capture: "not_run", external: "not_run", commit: "not_run", render: "not_run" });
    expect(readFileSync(stateFile, "utf8")).toBe(before);
    expect(events(a).filter((e) => e.event === "sync").map((e) => e.reason_code).at(-1)).toBe("watcher_stopped");
  });
});
