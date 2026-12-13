import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { installDevice, type InstallDeps } from "../src/install.js";
import type { Runner } from "../src/exec.js";
import { sourceCacheDir } from "../src/sources/cache.js";
import { takeOverOverlay } from "../src/overlay.js";
import { loadState, saveState } from "../src/state.js";
import { git } from "./helpers/git.js";
import { installFixture, restoreEnv, saveEnv, type InstallFixture } from "./helpers/install.js";
import { makeUpstream } from "./helpers/upstream.js";

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = saveEnv();
});
afterEach(() => restoreEnv(saved));

const POLICY = `[skills]
pr = {}

[mcp.demo]
command = "demo-mcp"
env     = ["DEMO_TOKEN"]
agents  = ["codex"]

[agents.codex.mcp]
ignore = ["mine"]
`;
const SETTINGS = `{\n  "theme": "dark"\n}\n`;
const LEGACY_HOOK = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: '"/opt/n/node" "/opt/enplace/dist/cli.js" hook claude' }] }] } };

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

interface World extends InstallFixture {
  app: string;
  at: (rel: string) => string;
}

// A device with every trigger on, a library skill and a codex server it owns, an unowned skill and server beside them,
// a tracked file it edits as an overlay, and an agent hook an earlier build wrote.
async function installed(): Promise<World> {
  const f = installFixture(POLICY);
  const deps: InstallDeps = { ...f.deps, getSecret: async () => "value" };
  f.deps = deps;
  const at = (rel: string) => join(f.home, rel);
  write(at(".codex/config.toml"), `[mcp_servers.mine]\ncommand = "mine"\n`);
  write(at(".claude/skills/mine/SKILL.md"), "---\nname: mine\ndescription: mine\n---\n");
  write(at(".pi/agent/trust.json"), "{}");
  const up = makeUpstream({ ".agents/skills/pr/SKILL.md": "---\nname: pr\n---\nteam\n", ".pi/settings.json": SETTINGS });
  const app = at("code/app");
  git(f.home, "clone", "-q", up.bare, app);
  git(app, "config", "remote.origin.url", "git@github.com:o/app.git");
  git(app, "config", `url.${up.url}.insteadOf`, "git@github.com:o/app.git");
  write(at(".pi/agent/trust.json"), JSON.stringify({ [app]: true }));

  const r = await installDevice({ repoUrl: f.bare, triggers: { timer: true, watch: true, gitHooks: true, serve: true } }, f.deps);
  expect(r.status).not.toBe("refused");
  write(at(".claude/settings.json"), JSON.stringify(LEGACY_HOOK, null, 2));
  return { ...f, app, at };
}

const plist = (w: World, name: string) => w.at(`Library/LaunchAgents/com.enplace.${name}.plist`);
const hook = (w: World) => w.at("code/proj/.git/hooks/post-checkout");
const link = (w: World) => w.at(".claude/skills/pr");
const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const codex = (w: World) => readFileSync(w.at(".codex/config.toml"), "utf8");

// Every file under the device's home, so a plan can be shown to have written nothing.
function snapshot(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) snapshot(p, out);
    else if (e.isFile()) out[p] = readFileSync(p, "utf8");
    else out[p] = "link";
  }
  return out;
}

const uninstall = (w: Pick<InstallFixture, "deps">, ...flags: string[]) => run(["uninstall", ...flags, "--json"], w.deps);
const parse = (stdout: string) => JSON.parse(stdout) as {
  status: string; changed: { item: string }[]; effect: { item: string; state: string; after: string }[]; needs_you: { reason_code: string; action: string }[];
  unchanged: { reason_code: string }[]; artifacts: { id: string }[];
};

describe("uninstall", () => {
  it("prints a plan and writes nothing without --yes or with --dry-run", async () => {
    const w = await installed();
    const before = snapshot(w.home);
    const calls = w.calls.length;

    const r = await uninstall(w);
    const out = parse(r.stdout);
    expect(r.code).toBe(2);
    expect(out.status).toBe("planned");
    expect(out.artifacts.map((a) => a.id)).toEqual(expect.arrayContaining([
      "service:sync", "service:watch", "service:serve", "git-hooks", "session-hooks", "tracked-overlays", "state",
    ]));
    expect(out.artifacts.map((a) => a.id)).not.toContain("skill-links");
    expect(out.effect.find((e) => e.item === "state")).toMatchObject({ after: expect.stringContaining("trimmed") });
    expect(out.effect.every((e) => e.state === "planned")).toBe(true);

    expect(snapshot(w.home)).toEqual(before);
    expect(w.calls.length).toBe(calls);

    expect((await uninstall(w, "--dry-run")).code).toBe(0);
    expect(parse((await uninstall(w, "--dry-run", "--yes")).stdout).status).toBe("planned");
    expect(snapshot(w.home)).toEqual(before);
  }, 90_000);

  it("removes each artifact with --yes and leaves rendered links and MCP entries", async () => {
    const w = await installed();
    expect(isLink(link(w))).toBe(true);
    expect(existsSync(plist(w, "watch"))).toBe(true);
    expect(existsSync(hook(w))).toBe(true);
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^S /);
    expect(codex(w)).toContain("demo");
    w.calls.length = 0;

    const r = await uninstall(w, "--yes");
    const out = parse(r.stdout);
    expect(out.status).toBe("applied");

    for (const name of ["sync", "watch", "serve"]) expect(existsSync(plist(w, name))).toBe(false);
    expect(w.calls).toContainEqual(["launchctl", "bootout", "gui/501/com.enplace.watch"]);
    expect(existsSync(hook(w))).toBe(false);
    expect(readFileSync(w.at(".claude/settings.json"), "utf8")).not.toContain("cli.js");
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^H /);
    expect(readFileSync(join(w.app, ".pi/settings.json"), "utf8")).toBe(SETTINGS);
    expect(existsSync(w.at(".config/enplace/device.toml"))).toBe(true);
    expect(existsSync(w.at(".config/enplace/owned.json"))).toBe(true);

    expect(isLink(link(w))).toBe(true);
    expect(codex(w)).toContain("demo");
    expect(out.unchanged.map((u) => u.reason_code)).toEqual(expect.arrayContaining(["links_kept", "not_touched"]));
    expect(existsSync(join(w.home, "skills/enplace.toml"))).toBe(true);
  }, 90_000);

  it("keeps stored credentials and lists their names under Needs you", async () => {
    const w = await installed();
    write(w.at(".config/enplace/secrets.toml"), `DEMO_TOKEN = "value"\n`);
    const out = parse((await uninstall(w, "--yes")).stdout);
    const creds = out.needs_you.filter((n) => n.reason_code.startsWith("credentials"));
    expect(creds.map((n) => n.reason_code)).toEqual(["credentials_kept", "credentials_file_kept"]);
    expect(creds[0]!.action).toContain("DEMO_TOKEN");
    expect(creds[0]!.action).toContain("delete-generic-password");
    expect(readFileSync(w.at(".config/enplace/secrets.toml"), "utf8")).toBe(`DEMO_TOKEN = "value"\n`);
  }, 90_000);

  it("--purge removes what it owns and leaves an unowned skill and server", async () => {
    const w = await installed();
    expect(isLink(link(w))).toBe(true);
    expect(Object.keys(loadState().links).length).toBeGreaterThan(0);

    const r = await uninstall(w, "--purge", "--yes");
    const out = parse(r.stdout);
    expect(out.status).toBe("applied");

    expect(isLink(link(w))).toBe(false);
    expect(existsSync(w.at(".codex/skills/pr"))).toBe(false);
    expect(codex(w)).not.toContain("demo");
    expect(codex(w)).toContain("[mcp_servers.mine]");
    expect(existsSync(w.at(".claude/skills/mine/SKILL.md"))).toBe(true);
    expect(out.unchanged.map((u) => u.reason_code)).not.toContain("links_kept");
    expect(existsSync(join(w.home, "skills/pr/SKILL.md"))).toBe(true);
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 90_000);

  it("--purge lets go of an owned server edited by hand and finishes", async () => {
    const w = await installed();
    write(w.at(".codex/config.toml"), codex(w).replace("demo-mcp", "demo-mcp-edited"));
    expect(codex(w)).toContain("demo-mcp-edited");

    const out = parse((await uninstall(w, "--purge", "--yes")).stdout);
    expect(out.status).toBe("applied");
    expect(out.needs_you.map((n) => n.reason_code)).not.toContain("uninstall_incomplete");
    expect(out.unchanged.map((u) => u.reason_code)).toContain("hand_edited_kept");
    expect(codex(w)).toContain("demo-mcp-edited");
    expect(codex(w)).toContain("[mcp_servers.mine]");
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 90_000);

  it("is a no-op when run again", async () => {
    const w = await installed();
    await uninstall(w, "--purge", "--yes");
    const before = snapshot(w.home);
    w.calls.length = 0;

    const r = await uninstall(w, "--purge", "--yes");
    const out = parse(r.stdout);
    expect(r.code).toBe(0);
    expect(out.status).toBe("no_change");
    expect(out.changed).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(snapshot(w.home)).toEqual(before);
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 90_000);

  it("keeps config and state when a removal fails, and a rerun finishes the job", async () => {
    const w = await installed();
    // git tracks the agent file that holds the hook, so the edit is refused
    git(w.at(".claude"), "init", "-q", "-b", "main");
    git(w.at(".claude"), "add", "settings.json");
    git(w.at(".claude"), "commit", "-q", "-m", "track");

    const first = parse((await uninstall(w, "--yes")).stdout);
    expect(first.needs_you.map((n) => n.reason_code)).toContain("agent_hook_failed");
    expect(existsSync(plist(w, "watch"))).toBe(false);
    expect(existsSync(hook(w))).toBe(false);
    expect(existsSync(w.at(".config/enplace/device.toml"))).toBe(true);
    expect(existsSync(w.at(".config/enplace/owned.json"))).toBe(true);
    expect(first.unchanged.map((u) => u.reason_code)).toContain("kept_for_rerun");

    rmSync(w.at(".claude/.git"), { recursive: true, force: true });
    const second = parse((await uninstall(w, "--yes")).stdout);
    expect(second.status).toBe("applied");
    expect(second.needs_you.map((n) => n.reason_code)).not.toContain("agent_hook_failed");
    expect(readFileSync(w.at(".claude/settings.json"), "utf8")).not.toContain("cli.js");
  }, 120_000);

  it("keeps state and the source cache when a removal the planner declined leaves an entry behind", async () => {
    const w = await installed();
    write(join(sourceCacheDir(), "demo", "file"), "cached");
    // git tracks the codex config, so the planner declines to edit it and reports no *_failed code
    git(w.at(".codex"), "init", "-q", "-b", "main");
    git(w.at(".codex"), "add", "config.toml");
    git(w.at(".codex"), "commit", "-q", "-m", "track");

    const first = parse((await uninstall(w, "--purge", "--yes")).stdout);
    expect(first.needs_you.map((n) => n.reason_code)).toContain("tracked_config");
    expect(first.effect.find((e) => e.item === "mcp-entries")?.state).toBe("unchanged");
    expect(codex(w)).toContain("demo");
    expect(existsSync(w.at(".config/enplace/owned.json"))).toBe(true);
    expect(existsSync(w.at(".config/enplace/device.toml"))).toBe(true);
    expect(existsSync(join(sourceCacheDir(), "demo", "file"))).toBe(true);
    expect(first.unchanged.map((u) => u.reason_code)).toContain("kept_for_rerun");

    rmSync(w.at(".codex/.git"), { recursive: true, force: true });
    const second = parse((await uninstall(w, "--purge", "--yes")).stdout);
    expect(second.status).toBe("applied");
    expect(codex(w)).not.toContain("demo");
    expect(codex(w)).toContain("[mcp_servers.mine]");
    expect(existsSync(sourceCacheDir())).toBe(false);
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 120_000);

  it("keeps the overlay record when git refuses to clear its flag, and a rerun parks it", async () => {
    const w = await installed();
    const lock = join(w.app, ".git", "index.lock");
    writeFileSync(lock, "");

    const first = parse((await uninstall(w, "--yes")).stdout);
    expect(first.needs_you.map((n) => n.reason_code)).toContain("overlay_failed");
    expect(first.changed.map((c) => c.item)).not.toContain(join(w.app, ".pi/settings.json"));
    expect(first.effect.find((e) => e.item === "tracked-overlays")?.state).toBe("unchanged");
    rmSync(lock);
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^S /);
    expect(Object.keys(loadState().keys).some((k) => k.startsWith("overlay:"))).toBe(true);
    expect(existsSync(w.at(".config/enplace/device.toml"))).toBe(true);

    const second = parse((await uninstall(w, "--yes")).stdout);
    expect(second.status).toBe("applied");
    expect(second.needs_you.map((n) => n.reason_code)).not.toContain("overlay_failed");
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^H /);
    expect(readFileSync(join(w.app, ".pi/settings.json"), "utf8")).toBe(SETTINGS);
    expect(Object.keys(loadState().keys).some((k) => k.startsWith("overlay:"))).toBe(false);
  }, 120_000);

  it("hands a taken-over file back with your edit, still flagged, and drops its record", async () => {
    const w = await installed();
    const file = join(w.app, ".pi/settings.json");
    const mine = `{\n  "theme": "dark",\n  "editor": "vim"\n}\n`;
    // Swap enplace's own record for a take-over of the flagged file.
    const state = loadState();
    for (const k of Object.keys(state.keys)) if (k.startsWith("overlay:")) delete state.keys[k];
    writeFileSync(file, mine);
    expect((await takeOverOverlay(state, file)).kind).toBe("taken");
    saveState(state);

    const out = parse((await uninstall(w, "--yes")).stdout);
    expect(out.status).toBe("applied");
    expect(out.changed.map((c) => c.item)).toContain(file);
    expect(readFileSync(file, "utf8")).toBe(mine);
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^S /);
    expect(Object.keys(loadState().keys).some((k) => k.startsWith("overlay:"))).toBe(false);
  }, 120_000);

  it("says it could not read a taken-over file, instead of blaming git, and keeps it as it is", async () => {
    const w = await installed();
    const file = join(w.app, ".pi/settings.json");
    const mine = `{\n  "theme": "dark",\n  "editor": "vim"\n}\n`;
    const state = loadState();
    for (const k of Object.keys(state.keys)) if (k.startsWith("overlay:")) delete state.keys[k];
    writeFileSync(file, mine);
    expect((await takeOverOverlay(state, file)).kind).toBe("taken");
    saveState(state);
    // The committed version stops parsing while the file stays taken over.
    const broken = join(w.app, "broken.json");
    writeFileSync(broken, "{ not json\n");
    const blob = git(w.app, "hash-object", "-w", "broken.json");
    git(w.app, "update-index", "--cacheinfo", `100644,${blob},.pi/settings.json`);
    git(w.app, "update-index", "--skip-worktree", "--", ".pi/settings.json");

    const out = parse((await uninstall(w, "--yes")).stdout);
    const codes = out.needs_you.map((n) => n.reason_code);
    expect(codes).toContain("local_edit_unreadable");
    expect(codes).not.toContain("overlay_failed");
    expect(readFileSync(file, "utf8")).toBe(mine);
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^S /);
    expect(Object.keys(loadState().keys).some((k) => k.startsWith("overlay:"))).toBe(true);
  }, 120_000);

  it("a plain run keeps only the render ownership records, so a later --purge removes them", async () => {
    const w = await installed();
    const out = parse((await uninstall(w, "--yes")).stdout);
    const kept = out.unchanged.find((u) => u.reason_code === "links_kept") as { reason_code: string; reason?: string } | undefined;
    expect(kept?.reason).toMatch(/skill link/);
    expect(kept?.reason).toMatch(/MCP entry/);
    expect(kept?.reason).toContain("uninstall --purge");

    const state = loadState();
    expect(Object.keys(state.links).length).toBeGreaterThan(0);
    expect(Object.keys(state.hashes).some((k) => k.startsWith("mcp:"))).toBe(true);
    expect(Object.keys(state.keys).filter((k) => /^(service|overlay|hook):/.test(k))).toEqual([]);
    expect(existsSync(w.at(".config/enplace/device.toml"))).toBe(true);
    expect(existsSync(w.at(".config/enplace/journal.jsonl"))).toBe(false);

    const again = parse((await uninstall(w, "--yes")).stdout);
    expect(again.status).toBe("no_change");
    expect(again.unchanged.map((u) => u.reason_code)).toContain("links_kept");

    const purged = parse((await uninstall(w, "--purge", "--yes")).stdout);
    expect(purged.status).toBe("applied");
    expect(isLink(link(w))).toBe(false);
    expect(codex(w)).not.toContain("demo");
    expect(codex(w)).toContain("[mcp_servers.mine]");
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 120_000);

  it("reports a Windows scheduled task that schtasks could not delete and keeps state for a rerun", async () => {
    const f = installFixture(`[skills]\npr = {}\n`);
    const tasks = new Set<string>();
    let deleteFails = true;
    const run: Runner = async (cmd, args) => {
      f.calls.push([cmd, ...args]);
      if (cmd !== "schtasks") return { status: 0, stdout: "", stderr: "" };
      const name = args[args.indexOf("/TN") + 1]!;
      if (args[0] === "/Create") tasks.add(name);
      if (args[0] === "/Delete") {
        if (deleteFails) return { status: 1, stdout: "", stderr: "Access is denied" };
        tasks.delete(name);
      }
      return { status: args[0] === "/Query" && !tasks.has(name) ? 1 : 0, stdout: "", stderr: "" };
    };
    const deps: InstallDeps = { ...f.deps, run, platform: "win32" };
    const w = { ...f, deps };
    expect((await installDevice({ repoUrl: f.bare, triggers: { timer: true, watch: false, gitHooks: false, serve: false } }, deps)).status).not.toBe("refused");
    expect(tasks.size).toBe(1);

    const first = parse((await uninstall(w, "--purge", "--yes")).stdout);
    expect(first.needs_you.map((n) => n.reason_code)).toContain("service_failed");
    expect(first.effect.find((e) => e.item === "service:sync")?.state).toBe("unchanged");
    expect(tasks.size).toBe(1);
    expect(existsSync(join(f.home, ".config/enplace/owned.json"))).toBe(true);
    expect(existsSync(join(f.home, ".config/enplace/device.toml"))).toBe(true);

    deleteFails = false;
    const second = parse((await uninstall(w, "--purge", "--yes")).stdout);
    expect(second.status).toBe("applied");
    expect(tasks.size).toBe(0);
    expect(existsSync(join(f.home, ".config/enplace"))).toBe(false);
  }, 120_000);
});
