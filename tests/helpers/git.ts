import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitBin } from "../../src/git.js";

export function tempDir(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), "enplace-git-")));
}

// Throwaway fixtures waste work a real repository would want: auto gc and maintenance passes, the
// fsmonitor, commit signing, and an fsync flush per ref and object write. These keys ride in the
// environment, so they reach the git processes the code under test spawns as well as ours.
export const GIT_FAST_CONFIG = {
  "gc.auto": "0",
  "maintenance.auto": "false",
  "core.fsmonitor": "false",
  "core.fsync": "none",
  "commit.gpgsign": "false",
  "advice.detachedHead": "false",
  "advice.statusHints": "false",
};

export function fastConfigEnv(): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(Object.keys(GIT_FAST_CONFIG).length) };
  Object.entries(GIT_FAST_CONFIG).forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

export function fastConfigText(): string {
  const sections = new Map<string, string[]>();
  for (const [key, value] of Object.entries(GIT_FAST_CONFIG)) {
    const section = key.slice(0, key.indexOf("."));
    const lines = sections.get(section) ?? [];
    lines.push(`\t${key.slice(key.indexOf(".") + 1)} = ${value}`);
    sections.set(section, lines);
  }
  return [...sections].map(([section, lines]) => `[${section}]\n${lines.join("\n")}\n`).join("");
}

// Files git writes an absolute path into: a repository config's remote URLs, and the links that tie a
// linked worktree to its git dir. Everything else in a fixture is content.
const REPATHED = new Set(["config", "gitdir", "commondir", ".git"]);

const TEMPLATE_VERSION = 1;

// globalSetup points this at one directory and removes it after the run.
export function fixturesRoot(): string {
  return process.env.ENPLACE_FIXTURES ?? join(tmpdir(), `enplace-fixtures-${process.pid}`);
}

const built = new Map<string, string>();

// A fixture shape is built once for the whole suite and copied after that, so a test skips the git
// commands that built it and the copy needs no git command to point at itself.
export function fromTemplate(key: string, dest: string, build: (dir: string) => void): void {
  const src = template(key, build);
  cpSync(src, dest, { recursive: true });
  repath(dest, src, dest);
}

function template(key: string, build: (dir: string) => void): string {
  const cached = built.get(key);
  if (cached) return cached;
  const root = fixturesRoot();
  const target = join(root, `${TEMPLATE_VERSION}-${createHash("sha1").update(key).digest("hex").slice(0, 16)}`);
  if (!existsSync(target)) {
    mkdirSync(root, { recursive: true });
    const staging = mkdtempSync(join(root, "building-"));
    build(staging);
    repath(staging, staging, target);
    try {
      renameSync(staging, target);
    } catch {
      rmSync(staging, { recursive: true, force: true }); // another worker finished the same shape first
    }
  }
  built.set(key, target);
  return target;
}

// Git writes a Windows path into config with its backslashes doubled, and into gitdir files with forward slashes.
const spellings = (path: string): string[] => [...new Set([path.replaceAll("\\", "\\\\"), path, path.replaceAll("\\", "/")])];

function repath(root: string, from: string, to: string): void {
  const pairs = spellings(from).map((f, i) => [f, spellings(to)[i] ?? to] as const);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) repath(path, from, to);
    else if (entry.isFile() && REPATHED.has(entry.name)) {
      const text = readFileSync(path, "utf8");
      const next = pairs.reduce((t, [f, r]) => t.split(f).join(r), text);
      if (next !== text) writeFileSync(path, next);
    }
  }
}

export function git(cwd: string, ...args: string[]): string {
  const home = join(cwd, ".home-isolated");
  return execFileSync(gitBin(), args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...fastConfigEnv(),
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
}

export function initRepo(remotes: Record<string, string> = {}): string {
  const dir = tempDir();
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  for (const [name, url] of Object.entries(remotes)) git(dir, "remote", "add", name, url);
  return dir;
}

// Points origin at an ssh remote whose ssh command fails the way a refused deploy key does.
export function denyPublickey(scriptDir: string, clone: string): void {
  const ssh = join(scriptDir, "deny-ssh.sh");
  writeFileSync(ssh, "#!/bin/sh\necho 'git@github.com: Permission denied (publickey).' >&2\nexit 255\n");
  chmodSync(ssh, 0o755);
  git(clone, "config", "core.sshCommand", ssh);
  git(clone, "remote", "set-url", "origin", "git@github.com:o/r.git");
}
