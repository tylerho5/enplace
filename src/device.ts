import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { repoIdentity } from "./identity.js";
import { CONFIG_DIR_NAME, DEVICE_FILE } from "./name.js";
import { listWorktrees } from "./worktrees.js";

export interface Device {
  device: string;
  repo: string;
  searchRoots: string[];
  linkKind: "symlink" | "junction";
  memoryRepo?: string;
  triggers?: Triggers;
  // An agent left out uses its default home, whatever the calling process inherited.
  homes?: Partial<Record<HomeAgent, string>>;
}

// The variable each agent reads its home from; the device sets it, since a caller can carry another account's.
export const HOME_VARS = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", pi: "PI_CODING_AGENT_DIR" } as const;
export type HomeAgent = keyof typeof HOME_VARS;

// On Windows a rooted path without a drive (\agent) resolves against the caller's current drive.
const fullPath = (p: string) => (process.platform === "win32" ? /^([A-Za-z]:[\\/]|[\\/]{2})/.test(p) : isAbsolute(p));

function parseHomes(file: string, h: unknown): Partial<Record<HomeAgent, string>> | undefined {
  if (h === undefined) return undefined;
  if (typeof h !== "object" || h === null || Array.isArray(h)) throw new Error(`${file}: [homes] must be a table`);
  const out: Partial<Record<HomeAgent, string>> = {};
  for (const [key, v] of Object.entries(h)) {
    if (!(key in HOME_VARS)) throw new Error(`${file}: homes.${key} is not one of ${Object.keys(HOME_VARS).join(", ")}`);
    if (typeof v !== "string") throw new Error(`${file}: homes.${key} must be a string`);
    if (!HOME_PREFIX.test(v) && !fullPath(v)) throw new Error(`${file}: homes.${key} must be an absolute path or start with ~`);
    out[key as HomeAgent] = expandHome(v);
  }
  return out;
}

// Sets each agent's home variable to the device's value, and removes one the device leaves out.
export function pinHomes(env: NodeJS.ProcessEnv, homes: Device["homes"] = {}): void {
  for (const [agent, name] of Object.entries(HOME_VARS) as [HomeAgent, string][]) {
    const home = homes[agent];
    if (home === undefined) delete env[name];
    else env[name] = home;
  }
}

// Pins each env to the device file's homes, read now so an edit reaches a long-running watcher; no file means defaults.
export function pinDeviceHomes(...envs: (NodeJS.ProcessEnv | undefined)[]): void {
  const homes = (() => {
    try {
      return loadDevice().homes;
    } catch {
      return undefined;
    }
  })();
  for (const env of new Set(envs)) if (env) pinHomes(env, homes);
}

// What starts a sync without the user running one. Each is off unless install was given its flag.
export interface Triggers {
  timer: boolean;
  watch: boolean;
  gitHooks: boolean;
  // Not a sync trigger: keeps the dashboard server running in the background.
  serve: boolean;
}

export const TRIGGER_KEYS = { timer: "timer", watch: "watch", gitHooks: "git_hooks", serve: "serve" } as const satisfies Record<keyof Triggers, string>;
export const NO_TRIGGERS: Triggers = { timer: false, watch: false, gitHooks: false, serve: false };
// A device file written before [triggers] existed keeps every trigger it was installed with; serve came later.
export const LEGACY_TRIGGERS: Triggers = { timer: true, watch: true, gitHooks: true, serve: false };

function parseTriggers(file: string, t: unknown): Triggers {
  if (t === undefined) return { ...LEGACY_TRIGGERS };
  if (typeof t !== "object" || t === null || Array.isArray(t)) throw new Error(`${file}: [triggers] must be a table`);
  const table = t as Record<string, unknown>;
  const out = { ...NO_TRIGGERS };
  for (const [key, name] of Object.entries(TRIGGER_KEYS) as [keyof Triggers, string][]) {
    const v = table[name];
    if (v === undefined) continue;
    if (typeof v !== "boolean") throw new Error(`${file}: triggers.${name} must be true or false`);
    out[key] = v;
  }
  return out;
}

export const triggersOf = (d: Pick<Device, "triggers">): Triggers => d.triggers ?? { ...LEGACY_TRIGGERS };

// Puts a top-level key above the first table, where TOML reads it as top-level.
export function withTopLevel(text: string, line: string): string {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*\[/.test(l));
  if (at < 0) return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
  const head = lines.slice(0, at).join("\n").replace(/\n*$/, "");
  return `${head}${head ? "\n" : ""}${line}\n\n${lines.slice(at).join("\n")}`;
}

export const triggersToml = (t: Triggers) =>
  `[triggers]\n${(Object.entries(TRIGGER_KEYS) as [keyof Triggers, string][]).map(([k, name]) => `${name.padEnd(9)} = ${t[k]}`).join("\n")}\n`;

// Replaces the [triggers] table of a device file, keeping every other line as written.
export function withTriggers(text: string, t: Triggers): string {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*\[triggers\]\s*(#.*)?$/.test(l));
  let kept = lines;
  if (start >= 0) {
    const next = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
    kept = [...lines.slice(0, start), ...(next >= 0 ? lines.slice(next) : [])];
  }
  const body = kept.join("\n").replace(/\n*$/, "");
  return `${body}\n\n${triggersToml(t)}`;
}

export interface Checkout {
  excludeFile?: string;
  path: string;
  identity: string | null;
  worktrees: string[];
}

export const configDir = () => join(homedir(), ".config", CONFIG_DIR_NAME);

const HOME_PREFIX = /^(~|\{home\})(?=$|[\\/])/;

export function expandHome(p: string): string {
  const m = HOME_PREFIX.exec(p);
  return resolve(m ? homedir() + p.slice(m[0].length) : p);
}

export function loadDevice(file = join(configDir(), DEVICE_FILE)): Device {
  const t = parseToml(readFileSync(file, "utf8")) as Record<string, unknown>;
  const str = (k: string) => {
    if (typeof t[k] !== "string") throw new Error(`${file}: ${k} must be a string`);
    return t[k] as string;
  };
  const roots = t.search_roots ?? [];
  if (!Array.isArray(roots) || !roots.every((r) => typeof r === "string")) {
    throw new Error(`${file}: search_roots must be an array of strings`);
  }
  const linkKind = t.link_kind ?? "symlink";
  if (linkKind !== "symlink" && linkKind !== "junction") throw new Error(`${file}: link_kind must be symlink or junction`);
  if (t.memory_repo !== undefined && typeof t.memory_repo !== "string") throw new Error(`${file}: memory_repo must be a string`);
  const homes = parseHomes(file, t.homes);
  return {
    device: str("device"), repo: expandHome(str("repo")), searchRoots: roots.map(expandHome), linkKind,
    triggers: parseTriggers(file, t.triggers),
    ...(homes ? { homes } : {}),
    ...(t.memory_repo !== undefined ? { memoryRepo: expandHome(t.memory_repo as string) } : {}),
  };
}

export function listLibrary(repoDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const dirs = (d: string) => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  };
  const add = (name: string, dir: string) => {
    if (!out.has(name) && existsSync(join(dir, "SKILL.md"))) out.set(name, dir);
  };
  for (const name of dirs(repoDir)) add(name, join(repoDir, name));
  const installed = join(repoDir, "installed");
  for (const author of dirs(installed)) {
    for (const name of dirs(join(installed, author))) add(name, join(installed, author, name));
  }
  return out;
}

// The hook folders in the library, hooks/<name>/: scripts a [hook.<name>] entry runs, which are not skills.
export function listHooks(repoDir: string): Map<string, string> {
  const root = join(repoDir, "hooks");
  try {
    return new Map(readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort().map((n) => [n, join(root, n)]));
  } catch {
    return new Map();
  }
}

const SKIP = (name: string) => name.startsWith(".") || name === "node_modules";

export async function checkoutAt(dir: string): Promise<Checkout> {
  const worktrees = (await listWorktrees(dir)).map((w) => realpathSync(w));
  return { path: worktrees[0] ?? realpathSync(dir), identity: await repoIdentity(dir), worktrees };
}

export async function discoverCheckouts(device: Device, depth = 3, known?: { cwd: string; here: Checkout | null }): Promise<Checkout[]> {
  const found = new Set<string>();
  const walk = (dir: string, level: number) => {
    const git = join(dir, ".git");
    if (existsSync(git)) {
      if (statSync(git).isDirectory()) found.add(realpathSync(dir));
      return;
    }
    if (level >= depth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isDirectory() && !SKIP(e.name)) walk(join(dir, e.name), level + 1);
  };
  for (const root of device.searchRoots) walk(root, 0);
  // A linked worktree can have its own origin, so only reuse a lookup made in the main checkout.
  return Promise.all([...found].sort().map((dir) => known?.cwd === dir && known.here?.path === dir ? known.here : checkoutAt(dir)));
}
