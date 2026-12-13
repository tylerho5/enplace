import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Runner } from "../../src/exec.js";
import { NAME } from "../../src/name.js";
import type { SyncDeps } from "../../src/sync.js";
import { fromTemplate, git, tempDir } from "./git.js";

// A disposable clone, remote and device with a policy the caller can replace.
export const SKILLS = ["pr", "to-spec", "grill-with-docs"];

export const BASE_POLICY = `[groups]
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

// An installed Claude plugin, so the fixture device observes it on sync as well as in its seeded inventory.
export function installClaudePlugin(home: string, id: string, skills: string[]) {
  const dir = join(home, ".claude/plugins/cache", id);
  for (const s of skills) writeSkill(join(dir, "skills"), s);
  mkdirSync(join(home, ".claude/plugins"), { recursive: true });
  writeFileSync(join(home, ".claude/plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { [id]: [{ scope: "user", installPath: dir }] } }));
}

export const okRunner: Runner = async () => ({ status: 0, stdout: "", stderr: "" });

export function writeSkill(dir: string, name: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
}

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];

export interface Fixture {
  home: string;
  clone: string;
  bare: string;
  billing: string;
  deps: SyncDeps;
  policy: () => string;
  remotePolicy: () => string;
  restore: () => void;
}

export function setupCli(policy = BASE_POLICY, files: Record<string, string> = {}): Fixture {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const { bare, home, clone, billing } = cliRepos(policy, files);
  const cfg = join(home, ".config", NAME);
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "device.toml"), `device = "macbook"\nrepo = ${JSON.stringify(clone)}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n`);
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/trust.json"), JSON.stringify({ [billing]: true }));
  const deps: SyncDeps = {
    run: okRunner, cwd: home, env: process.env, getSecret: async () => null, setSecret: async () => undefined,
    clock: () => new Date("2026-11-01T12:00:00Z"), managedSettingsFile: join(home, "managed-settings.json"),
  };
  return {
    home, clone, bare, billing, deps,
    policy: () => readFileSync(join(clone, "enplace.toml"), "utf8"),
    remotePolicy: () => git(bare, "show", "main:enplace.toml"),
    restore: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

// A bare remote, a pushed seed, the library clone under home/skills and a billing-worker checkout.
export function cliRepos(policy: string, files: Record<string, string> = {}) {
  const dir = tempDir();
  const bare = join(dir, "remote.git");
  const home = join(dir, "home");
  const clone = join(home, "skills");
  fromTemplate(JSON.stringify(["cli", policy, files]), dir, (d) => buildCli(d, policy, files));
  for (const repo of [join(dir, "seed"), clone]) git(repo, "remote", "set-url", "origin", bare);
  return { dir, bare, home, clone, billing: join(home, "code", "billing-worker") };
}

function buildCli(dir: string, policy: string, files: Record<string, string>): void {
  const bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(dir, "seed");
  git(dir, "init", "-q", "-b", "main", seed);
  git(seed, "remote", "add", "origin", bare);
  writeFileSync(join(seed, "enplace.toml"), policy);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, rel)), { recursive: true });
    writeFileSync(join(seed, rel), body);
  }
  for (const s of SKILLS) writeSkill(seed, s);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");
  const clone = join(dir, "home", "skills");
  git(dir, "clone", "-q", "-c", "user.name=t", "-c", "user.email=t@example.com", bare, clone);
  const billing = join(dir, "home", "code", "billing-worker");
  mkdirSync(billing, { recursive: true });
  git(billing, "init", "-q", "-b", "main");
  git(billing, "remote", "add", "origin", "git@github.com:acme/billing-worker.git");
}

export function writeRemote(fx: Fixture, rel: string, body: string) {
  writeFileSync(join(fx.clone, rel), body);
  git(fx.clone, "add", "-A");
  git(fx.clone, "commit", "-qm", `add ${rel}`);
  git(fx.clone, "push", "-q");
}

export function hook(fx: Fixture, name: string, body: string) {
  const path = join(fx.bare, "hooks", name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

// A Claude shim that fails one subcommand, for render-failure cases.
export function failingClaude(cmd: string, code = 42): Runner {
  return async (file, args) => {
    const sub = args.slice(0, 2).join(" ");
    if (file === "claude" && sub === cmd) return { status: code, stdout: "", stderr: "boom" };
    if (file === "claude" && args[0] === "mcp" && args[1] === "list") return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
}
