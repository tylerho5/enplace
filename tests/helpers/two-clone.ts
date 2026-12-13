import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Runner } from "../../src/exec.js";
import { ensureIgnore } from "../../src/repo.js";
import type { SyncDeps } from "../../src/sync.js";
import { fromTemplate, git, tempDir } from "./git.js";

export const later = () => new Date(Date.now() + 11 * 60_000);
export const okRunner: Runner = async () => ({ status: 0, stdout: "", stderr: "" });
export const linkTarget = (p: string) => (lstatSync(p).isSymbolicLink() ? realpathSync(p) : null);

export function remote(root: string, policy = "# policy\n", files: Record<string, string> = {}, ignore = true): string {
  const bare = join(root, "remote.git");
  fromTemplate(JSON.stringify(["remote", policy, files, ignore]), root, (dir) => buildRemote(dir, policy, files, ignore));
  git(join(root, "seed"), "remote", "set-url", "origin", bare);
  return bare;
}

function buildRemote(root: string, policy: string, files: Record<string, string>, ignore: boolean): void {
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
}

export interface Dev {
  name: string;
  home: string;
  clone: string;
  use: () => void;
  deps: (extra?: Partial<SyncDeps>) => SyncDeps;
}

export function device(root: string, name: string, bare: string, searchRoots: string[] = []): Dev {
  const home = join(root, `home-${name}`);
  const clone = join(home, "skills");
  mkdirSync(home, { recursive: true });
  git(root, "clone", "-q", "-c", `user.name=${name}`, "-c", `user.email=${name}@example.com`, bare, clone);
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

export function skillFolder(dir: string, name: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n---\n`);
}

export const newRoot = () => tempDir();
