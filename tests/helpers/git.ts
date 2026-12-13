import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempDir(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), "enplace-git-")));
}

// Each fixture shape is built once per worker and copied after that, so a test skips the git commands that built it.
const templates = new Map<string, string>();
export function fromTemplate(key: string, dest: string, build: (dir: string) => void): void {
  let src = templates.get(key);
  if (!src) {
    src = tempDir();
    build(src);
    templates.set(key, src);
  }
  cpSync(src, dest, { recursive: true });
}

export function git(cwd: string, ...args: string[]): string {
  const home = join(cwd, ".home-isolated");
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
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
