import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli.js";
import type { Runner } from "../../src/exec.js";
import { editMemoryInstructions } from "../../src/memory/instructions.js";
import { NAME } from "../../src/name.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
let saved: Record<string, string | undefined>;
let root: string;

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const tomlStr = (s: string) => JSON.stringify(s.replace(/\\/g, "/"));
const noopRunner: Runner = async () => ({ status: 1, stdout: "", stderr: "" });

function setupPair() {
  const bare = join(root, "central.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  put(
    join(seed, "memory.toml"),
    `# keep this comment\ncentral = ${tomlStr(`remote:${bare}`)}\n[devices.mac]\n[devices.win]\n[exclude]\npaths = ["!%TEMP%/**", "!/tmp/**", "!/private/tmp/**"]\n`,
  );
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");

  const mk = (name: string) => {
    const home = join(root, `home-${name}`);
    const clone = join(home, "memory");
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    git(root, "clone", "-q", bare, clone);
    put(
      join(home, ".config", NAME, "device.toml"),
      `device = ${JSON.stringify(name)}\nrepo = ${JSON.stringify(join(home, "skills"))}\nmemory_repo = ${JSON.stringify(clone)}\n`,
    );
    const vars = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
    const env = { ...process.env, ...vars };
    const cli = (argv: string[]) => {
      Object.assign(process.env, vars);
      return run(argv, { env, cwd: home, run: noopRunner });
    };
    return { name, home, clone, cli };
  };
  return { bare, mac: mk("mac"), win: mk("win") };
}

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

describe("editMemoryInstructions", () => {
  it("adds, replaces in place, and removes [instructions.<id>] while preserving comments and other tables", () => {
    const base = `# top comment\ncentral = "device:hub"\n\n[devices.hub]\n`;
    const added = editMemoryInstructions(base, "cursor", { project: [".cursorrules"], enabled: true });
    expect(added.existed).toBe(false);
    expect(added.text).toContain("# top comment");
    expect(added.text).toContain('[instructions.cursor]\nproject = [".cursorrules"]\n');

    const updated = editMemoryInstructions(added.text, "cursor", {
      user: { dir: "~/.cursor", files: ["rules.md"] },
      project: [".cursorrules", ".cursor/local.mdc"],
      enabled: true,
    });
    expect(updated.existed).toBe(true);
    expect(updated.text).toContain('user = { dir = "~/.cursor", files = ["rules.md"] }');
    expect(updated.text).toContain('project = [".cursorrules",".cursor/local.mdc"]');

    const removed = editMemoryInstructions(updated.text, "cursor", null);
    expect(removed.existed).toBe(true);
    expect(removed.text).toBe(`# top comment\ncentral = "device:hub"\n\n[devices.hub]\n`);
  });
});

describe("enplace memory instructions CLI", { timeout: 30_000 }, () => {
  it("supports list, add (--dry-run, apply, idempotent re-add, push to second machine), disable, and remove via CLI", async () => {
    const { mac, win } = setupPair();

    // 1. list shows built-in agents in JSON.
    const initial = await mac.cli(["memory", "instructions", "list", "--json"]);
    expect(initial.code).toBe(0);
    const list0 = JSON.parse(initial.stdout) as { instructions: { id: string; source: string }[] };
    expect(list0.instructions.map((r) => r.id)).toEqual(expect.arrayContaining(["antigravity", "claude", "codex", "generic", "pi"]));

    // 2. --dry-run plans without modifying memory.toml.
    const tomlBefore = read(join(mac.clone, "memory.toml"));
    const dry = await mac.cli([
      "memory", "instructions", "add", "gemini-cli",
      "--user-dir", "{env:TEST_GEMINI_HOME|~/.gemini-cli}",
      "--user-file", "GEMINI.md",
      "--project-file", "GEMINI.md",
      "--dry-run", "--json",
    ]);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout).status).toBe("planned");
    expect(read(join(mac.clone, "memory.toml"))).toBe(tomlBefore);

    // 3. Apply registers gemini-cli, commits, pushes, and syncs its file to the second device.
    mkdirSync(join(mac.home, ".gemini-cli"), { recursive: true });
    mkdirSync(join(win.home, ".gemini-cli"), { recursive: true });
    put(join(mac.home, ".gemini-cli", "GEMINI.md"), "gemini rules\n");

    const add = await mac.cli([
      "memory", "instructions", "add", "gemini-cli",
      "--user-dir", "{env:TEST_GEMINI_HOME|~/.gemini-cli}",
      "--user-file", "GEMINI.md",
      "--project-file", "GEMINI.md",
      "--json",
    ]);
    expect(add.code).toBe(0);
    expect(JSON.parse(add.stdout).status).toBe("applied");
    expect(read(join(mac.clone, "memory.toml"))).toContain("# keep this comment");

    // Re-running with the same options is a no-op.
    const again = await mac.cli([
      "memory", "instructions", "add", "gemini-cli",
      "--user-dir", "{env:TEST_GEMINI_HOME|~/.gemini-cli}",
      "--user-file", "GEMINI.md",
      "--project-file", "GEMINI.md",
      "--json",
    ]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout).status).toBe("no_change");

    // Second machine pulls memory.toml and receives GEMINI.md on its very first sync.
    const winSync = await win.cli(["memory", "sync", "--json"]);
    expect(winSync.code).toBe(0);
    expect(read(join(win.home, ".gemini-cli", "GEMINI.md"))).toBe("gemini rules\n");

    const afterList = JSON.parse((await win.cli(["memory", "instructions", "list", "--json"])).stdout) as {
      instructions: { id: string; source: string; enabled: boolean }[];
    };
    expect(afterList.instructions.find((r) => r.id === "gemini-cli")).toMatchObject({ source: "memory.toml", enabled: true });

    // 4. remove deletes the entry cleanly.
    const rem = await mac.cli(["memory", "instructions", "remove", "gemini-cli", "--json"]);
    expect(rem.code).toBe(0);
    expect(JSON.parse(rem.stdout).status).toBe("applied");
    expect(read(join(mac.clone, "memory.toml"))).not.toContain("[instructions.gemini-cli]");

    // Removing a built-in refuses and suggests --disabled.
    const remBuiltin = await mac.cli(["memory", "instructions", "remove", "claude", "--json"]);
    expect(remBuiltin.code).toBe(2);
    expect(remBuiltin.stdout).toContain("--disabled");

    // --disabled disables a built-in cleanly.
    const dis = await mac.cli(["memory", "instructions", "add", "antigravity", "--disabled", "--json"]);
    expect(dis.code).toBe(0);
    const listAfterDisable = JSON.parse((await mac.cli(["memory", "instructions", "list", "--json"])).stdout) as {
      instructions: { id: string; enabled: boolean }[];
    };
    expect(listAfterDisable.instructions.find((r) => r.id === "antigravity")?.enabled).toBe(false);
  });

  it("refuses a user dir another entry already holds and points to extending it", async () => {
    const { mac } = setupPair();
    const before = read(join(mac.clone, "memory.toml"));
    const r = await mac.cli(["memory", "instructions", "add", "claude-rules", "--user-dir", "~/.claude", "--user-file", "RULES.md", "--json"]);
    expect(r.code).not.toBe(0);
    expect(r.stdout).toContain("already used by claude");
    expect(r.stdout).toContain("CLAUDE.md");
    expect(read(join(mac.clone, "memory.toml"))).toBe(before);
  });

  it("refuses malformed options or unsafe paths before touching memory.toml", async () => {
    const { mac } = setupPair();
    const before = read(join(mac.clone, "memory.toml"));

    expect((await mac.cli(["memory", "instructions", "add", "x", "--user-dir", "~/.x", "--json"])).code).toBe(2);
    expect((await mac.cli(["memory", "instructions", "add", "x", "--user-file", "X.md", "--json"])).code).toBe(2);
    expect((await mac.cli(["memory", "instructions", "add", "x", "--project-file", "../escape.md", "--json"])).code).toBe(2);
    expect((await mac.cli(["memory", "instructions", "add", "x", "--json"])).code).toBe(2);
    expect(read(join(mac.clone, "memory.toml"))).toBe(before);
  });
});

describe("files commands", { timeout: 120_000 }, () => {
  it("adds paths under a checkout's project key or under home, lists and removes them, keeping memory.toml's comments", async () => {
    const { mac } = setupPair();
    const toml = () => read(join(mac.clone, "memory.toml"))!;

    const repo = join(mac.home, "repos", "demo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", "https://github.com/o/demo.git");
    const plans = join(repo, ".claude", "plans") + "/";

    const dry = await mac.cli(["files", "add", plans, "--dry-run", "--json"]);
    expect(JSON.parse(dry.stdout).status).toBe("planned");
    expect(toml()).not.toContain("project-files");

    const add = await mac.cli(["files", "add", plans, join(repo, "NOTES.md"), join(mac.home, ".pi", "agent", "my-memory"), "--json"]);
    expect(add.code).toBe(0);
    expect(toml()).toContain('[files.paths]\n"github.com/o/demo" = [".claude/plans","NOTES.md"]\n"~" = [".pi/agent/my-memory"]\n');
    expect(toml()).toContain("# keep this comment");
    expect(JSON.parse((await mac.cli(["files", "add", join(repo, ".claude", "plans"), "--json"])).stdout).status).toBe("no_change");

    const listed = JSON.parse((await mac.cli(["files", "list", "--json"])).stdout);
    expect(listed.files).toEqual({ enabled: true, paths: { "github.com/o/demo": [".claude/plans", "NOTES.md"], "~": [".pi/agent/my-memory"] } });

    expect((await mac.cli(["files", "add", join(repo, ".claude", "*.md"), "--json"])).code).toBe(2);
    expect((await mac.cli(["files", "add", join(root, "outside-home"), "--json"])).code).toBe(2);
    expect((await mac.cli(["files", "remove", join(repo, "missing"), "--json"])).code).toBe(2);

    const rem = await mac.cli(["files", "remove", join(repo, "NOTES.md"), "--json"]);
    expect(rem.code).toBe(0);
    expect(toml()).toContain('"github.com/o/demo" = [".claude/plans"]');
  });
});
