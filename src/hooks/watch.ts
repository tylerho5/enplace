import { existsSync, lstatSync, readFileSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { activeAgents, builtinAgents, DEFAULT_ACTIVE, loadRegistry, type AgentDef, type Env } from "../agents/registry.js";
import { configDir, discoverCheckouts, expandHome, listLibrary, pinDeviceHomes } from "../device.js";
import { startMemoryDaemon } from "../memory/daemon.js";
import { isReady, memoryReady } from "../memory/ready.js";
import { memorySync } from "../memory/sync.js";
import { EDIT_SETTLE_MS, newestMtime, SETTLE_MS } from "../intake.js";
import { DEVICE_FILE, POLICY_FILE } from "../name.js";
import { dirtyPaths, remoteMoved } from "../repo.js";
import { surfaces } from "../surfaces.js";
import { readDevice, sync, type SyncDeps } from "../sync.js";
import { claimWatcher, WATCH_PID } from "./timer.js";
import { parsePolicyAt } from "../sources/catalog.js";
import { buildIdentity } from "../version.js";

export { WATCH_PID };

export const DEBOUNCE_MS = 5_000;
export const BUILD_CHECK_MS = 60_000;
export const REMOTE_POLL_MS = 30_000;
export const MAX_POLL_MS = 10 * 60_000;
export const STOP_GRACE_MS = 10_000;

// Work still running at stop gets ms to finish, then the process exits: the launcher starts the new build, and a dead pid's locks are free.
export function exitWithin(ms = STOP_GRACE_MS, exit: () => void = () => process.exit(0)): void {
  setTimeout(exit, ms).unref();
}

export interface WatchTarget {
  path: string;
  // Only a change in what this returns counts; files agents rewrite constantly watch just their key paths.
  digest?: () => string;
}

export interface WatchOptions {
  paths: () => Promise<WatchTarget[]>;
  sync: () => Promise<unknown>;
  debounceMs?: number;
  settleMs?: number;
  watch?: typeof fsWatch;
}

interface Dir {
  watcher: FSWatcher;
  files: Map<string, WatchTarget> | null;
}

export function startWatch(opts: WatchOptions): { close: () => void; poke: () => void } {
  const debounce = opts.debounceMs ?? DEBOUNCE_MS;
  const settle = opts.settleMs ?? SETTLE_MS + debounce;
  const watch = opts.watch ?? fsWatch;
  const dirs = new Map<string, Dir>();
  const seen = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let later: NodeJS.Timeout | undefined;
  let running = false;
  let pending = false;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(fire, debounce);
  };
  const fire = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    await opts.sync().catch(() => undefined);
    running = false;
    await refresh();
    if (pending) {
      pending = false;
      schedule();
    }
  };
  const onEvent = (dir: string, name: string | null) => {
    const d = dirs.get(dir);
    if (!d) return;
    if (d.files === null) {
      clearTimeout(later);
      if (!closed) later = setTimeout(fire, settle);
      return schedule();
    }
    // A null name means the OS overflowed and dropped the event list, so any target here may have changed.
    const targets = name === null ? [...d.files.values()] : [d.files.get(name)].filter((t) => t !== undefined);
    if (targets.map(changed).includes(true)) schedule();
  };
  const changed = (t: WatchTarget) => {
    const now = digestOf(t);
    if (seen.get(t.path) === now) return false;
    seen.set(t.path, now);
    return true;
  };

  async function refresh() {
    if (closed) return;
    const targets = await opts.paths().catch(() => []);
    const want = new Map<string, Map<string, WatchTarget> | null>();
    for (const t of targets) {
      if (isDir(t.path)) {
        want.set(t.path, null);
        continue;
      }
      const dir = dirname(t.path);
      if (!isDir(dir)) continue;
      const files = want.has(dir) ? want.get(dir) : new Map<string, WatchTarget>();
      if (files === null) continue;
      files!.set(basename(t.path), t);
      want.set(dir, files!);
      if (!seen.has(t.path)) seen.set(t.path, digestOf(t));
    }
    for (const [dir, d] of dirs) {
      if (!want.has(dir)) {
        d.watcher.close();
        dirs.delete(dir);
      }
    }
    for (const [dir, files] of want) {
      const have = dirs.get(dir);
      if (have) {
        have.files = files;
        continue;
      }
      try {
        const watcher = watch(dir, { persistent: true }, (_e, name) => onEvent(dir, name ? name.toString() : null));
        watcher.on("error", () => {
          watcher.close();
          dirs.delete(dir);
        });
        dirs.set(dir, { watcher, files });
      } catch {
        // a folder that vanished between listing and watching is picked up on the next refresh
      }
    }
  }

  void refresh();
  return {
    poke: schedule,
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(later);
      for (const d of dirs.values()) d.watcher.close();
      dirs.clear();
    },
  };
}

export interface Freshness {
  // remote: the remote branch moved (null: it could not be read). dirty: a key naming the uncommitted
  // library files once they have settled, or null.
  check: () => Promise<{ remote: boolean | null; dirty: string | null }>;
  poke: () => void;
  everyMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
}

// Pokes the watcher when the remote moved or a settled library edit appeared. The remote is not a file
// this process can watch, and a busy sync drops its run, so a check repeats until the clone caught up.
// An unreadable remote backs off, so an offline laptop does not dial out every 30 seconds.
export function startFreshness(opts: Freshness): { close: () => void } {
  const every = opts.everyMs ?? REMOTE_POLL_MS;
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t: ReturnType<typeof setTimeout>) => clearTimeout(t));
  let wait = every;
  let seen: string | null = null;
  let closed = false;
  let timer: ReturnType<typeof setTimeout>;
  const tick = async () => {
    const o = await opts.check().catch(() => ({ remote: null, dirty: null }));
    if (closed) return;
    wait = o.remote === null ? Math.min(wait * 2, MAX_POLL_MS) : every;
    if (o.remote || (o.dirty !== null && o.dirty !== seen)) opts.poke();
    seen = o.dirty;
    timer = setTimer(() => void tick(), wait);
  };
  timer = setTimer(() => void tick(), every);
  return {
    close() {
      closed = true;
      clearTimer(timer);
    },
  };
}

// The watcher sees files in agents' skill folders, not inside the library's skill folders, so a library
// edit reaches the sync from here once it has been still for EDIT_SETTLE_MS.
export async function settledEdits(repo: string, now = Date.now()): Promise<string | null> {
  const paths = await dirtyPaths(repo).catch(() => []);
  if (!paths.length) return null;
  const folders = [...listLibrary(repo).values()].map((dir) => relative(repo, dir).split(sep).join("/"));
  let newest = 0;
  for (const p of paths) {
    const folder = folders.find((rel) => p.startsWith(`${rel}/`));
    const at = join(repo, ...(folder ?? p).split("/"));
    try {
      newest = Math.max(newest, folder ? await newestMtime(at) : lstatSync(at).mtimeMs);
    } catch {
      try {
        newest = Math.max(newest, lstatSync(dirname(at)).mtimeMs);
      } catch {
        // nothing left to date this path; the others decide
      }
    }
  }
  return now - newest >= EDIT_SETTLE_MS ? `${[...paths].sort().join("\0")}@${newest}` : null;
}

// Calls onStale once when the build this process started from is replaced on disk; an unreadable build counts as unchanged.
export function watchBuild(opts: { read?: () => string | null; onStale: () => void; everyMs?: number }): { close: () => void } {
  const read = opts.read ?? buildIdentity;
  let started = read();
  const timer = setInterval(() => {
    const now = read();
    if (now === null) return;
    if (started === null) started = now;
    else if (now !== started) {
      clearInterval(timer);
      opts.onStale();
    }
  }, opts.everyMs ?? BUILD_CHECK_MS);
  return { close: () => clearInterval(timer) };
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function digestOf(t: WatchTarget): string {
  return safe(t.digest ?? (() => readFileSync(t.path, "utf8")));
}

function safe(fn: () => string): string {
  try {
    return fn();
  } catch {
    return "\0unreadable";
  }
}

export async function watchTargets(env: Env = process.env): Promise<WatchTarget[]> {
  const deviceFile = { path: join(configDir(), DEVICE_FILE) };
  const loaded = readDevice();
  // A device file that fails to parse stays watched, so the edit that repairs it still starts a sync.
  if (!("device" in loaded)) return [deviceFile];
  const device = loaded.device;
  const policyFile = join(device.repo, POLICY_FILE);
  let registry: Record<string, AgentDef> = builtinAgents(env);
  let agents = DEFAULT_ACTIVE;
  try {
    const parsed = parsePolicyAt(device.repo, readFileSync(policyFile, "utf8"));
    if (!parsed.errors.length) {
      registry = loadRegistry(parsed.policy, env);
      agents = activeAgents(parsed.policy).filter((a) => registry[a]);
    }
  } catch {
    // an unreadable policy still leaves the built-in agents' surfaces worth watching
  }
  const checkouts = await discoverCheckouts(device).catch(() => []);
  const byFile = new Map<string, ReturnType<typeof surfaces>>();
  for (const s of surfaces(registry, agents, checkouts, env)) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
  const files: WatchTarget[] = [...byFile].map(([path, rows]) => ({
    path,
    digest: () => {
      const text = existsSync(path) ? readFileSync(path, "utf8") : null;
      return JSON.stringify(rows.map((s) => (text === null ? null : s.format.read(text, s.project))));
    },
  }));
  const roots = [...new Set(agents.flatMap((a) => registry[a]!.skillRoots.user.map((r) => expandHome(r.path))))];
  // A [homes] edit moves the files below, so it must start a sync even while the watcher is idle.
  return [{ path: policyFile }, deviceFile, ...files, ...roots.map((path) => ({ path }))];
}

export async function watchMain(deps: SyncDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  // Replaces the watcher an earlier install started: wscript detaches it from its task, so schtasks /End misses it.
  claimWatcher(join(configDir(), WATCH_PID));
  const w = startWatch({ paths: () => watchTargets(env), sync: () => { pinDeviceHomes(process.env, env); return sync({ scope: "all", quiet: true }, deps); } });
  const fresh = startFreshness({
    poke: w.poke,
    check: async () => {
      const loaded = readDevice();
      if (!("device" in loaded)) return { remote: false, dirty: null };
      const repo = loaded.device.repo;
      const [remote, dirty] = await Promise.all([remoteMoved(repo), settledEdits(repo)]);
      return { remote, dirty };
    },
  });
  const ready = memoryReady();
  const m = isReady(ready) ? startMemoryDaemon({ cfg: ready.cfg, reload: () => { const r = memoryReady(); return isReady(r) ? r.cfg : null; }, env, sync: () => { pinDeviceHomes(process.env, env); return memorySync(deps); } }) : undefined;
  await new Promise<void>((resolve) => {
    // The launcher (launchd, systemd or the Windows loop) restarts the watcher on the new build once this process exits.
    const build = watchBuild({ onStale: () => stop() });
    const stop = () => {
      build.close();
      fresh.close();
      w.close();
      m?.close();
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  exitWithin();
}
