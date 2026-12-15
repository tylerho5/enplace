import { existsSync, readFileSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { join, relative } from "node:path";
import type { Env } from "../agents/registry.js";
import type { Result } from "../output.js";
import { centralUrl } from "./central.js";
import type { MemoryConfig } from "./config.js";
import { registeredInstructions, toNativeRel, userDirs } from "./files.js";
import { matchGlob } from "./glob.js";
import { expandPath, type FolderStoreSpec } from "./spec.js";
import { listFolders } from "./strategies.js";

export interface MemoryDaemonOptions {
  cfg: MemoryConfig;
  reload?: () => MemoryConfig | null;
  heartbeatMs?: number;
  sync: () => Promise<unknown>;
  env: Env;
  self: string;
  clock?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  watch?: typeof fsWatch;
  platform?: NodeJS.Platform;
}

const MAX_BACKOFF_MS = 300_000;
const SAFETY_SYNC_MS = 5 * 60_000;
const HEARTBEAT_MS = 10_000;
const TEMP = /^\..*\.enplace-.*\.tmp$/;

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function counts(spec: FolderStoreSpec, root: string, rel: string | null): boolean {
  if (rel === null) return true;
  const path = rel.replace(/\\/g, "/");
  if (TEMP.test(path.slice(path.lastIndexOf("/") + 1))) return false;
  if (matchGlob(`${spec.folders}/**`, path) || matchGlob(spec.folders, path)) return true;
  return !path.includes("/") && (!path.includes(".") || isDir(`${root}/${path}`));
}

type Outcome = "failed" | "idle" | "active";

function outcome(r: unknown): Outcome {
  const res = r as Partial<Result> | null;
  if (res?.skipped || res?.needsYou?.some((n) => n.reason_code === "memory_sync_failed") ||
    res?.unchanged?.some((u) => u.reason_code === "memory_central_unreachable")) return "failed";
  return res?.status === "no_change" ? "idle" : "active";
}

// The hub's bare repo moves only when a device pushes, so its main ref files tell a tick whether a full pass has work.
const hubRefs = (bare: string) =>
  ["refs/heads/main", "packed-refs"].map((f) => {
    try {
      return readFileSync(join(bare, f), "utf8");
    } catch {
      return "-";
    }
  }).join("\0");

export function startMemoryDaemon(opts: MemoryDaemonOptions): { close: () => void } {
  const { env } = opts;
  let cfg = opts.cfg;
  const clock = opts.clock ?? Date.now;
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const watch = opts.watch ?? fsWatch;
  const linux = (opts.platform ?? process.platform) === "linux";
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const pollMs = (c: MemoryConfig) => (c.central.kind === "device" ? c.timing.pollSeconds.hub : c.timing.pollSeconds.remote) * 1000;
  const hubBare = (c: MemoryConfig) => {
    if (c.central.kind !== "device" || c.central.device !== opts.self) return null;
    try {
      return centralUrl(c, opts.self, env);
    } catch {
      return null;
    }
  };
  const safetyMs = (c: MemoryConfig) => Math.min(SAFETY_SYNC_MS, (c.mirrorFallback?.pollSeconds ?? Infinity) * 1000);
  let baseMs = pollMs(cfg);
  let bare = hubBare(cfg);
  let seenRefs = "";
  let nextFullAt = 0;
  let loaded = "";
  const watchers = new Map<string, FSWatcher>();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let heart: ReturnType<typeof setTimeout> | undefined;
  let beatAt = clock();
  let intervalMs = baseMs;
  let scheduledMs = baseMs;
  let scheduledAt = clock();
  let current: Promise<void> | null = null;
  let pending = false;
  let closed = false;

  const once = async () => {
    // Sampling before the exchange keeps a peer push during the pass visible on the next tick.
    if (bare) seenRefs = hubRefs(bare);
    const result = await opts.sync().then(outcome, (): Outcome => "failed");
    nextFullAt = result === "failed" ? 0 : clock() + safetyMs(cfg);
    const backoff = result === "failed" || (result === "idle" && !bare);
    intervalMs = backoff ? Math.min(intervalMs * 2, Math.max(MAX_BACKOFF_MS, baseMs)) : baseMs;
  };
  const due = () => !bare || clock() >= nextFullAt || hubRefs(bare) !== seenRefs;
  const trigger = (): Promise<void> => {
    if (current) {
      pending = true;
      return current;
    }
    current = (async () => {
      do {
        pending = false;
        await once();
      } while (pending && !closed);
    })().finally(() => {
      current = null;
    });
    return current;
  };
  const onChange = () => {
    if (closed) return;
    clearTimer(debounce);
    debounce = setTimer(() => void trigger().then(() => {
      if (!closed && intervalMs < scheduledMs) schedulePoll();
    }), cfg.timing.pushDebounceMs);
  };

  const attach = (key: string, path: string, recursive: boolean, match: (name: string | null) => boolean) => {
    if (watchers.has(key)) return;
    try {
      const w = watch(path, { recursive, persistent: true }, (_e, name) => {
        if (match(name ? name.toString() : null)) onChange();
      });
      w.on("error", () => {
        w.close();
        watchers.delete(key);
      });
      watchers.set(key, w);
    } catch {
      // picked up on the next poll tick
    }
  };
  const refresh = () => {
    const want = new Set<string>();
    const fold = (n: string) => ((opts.platform ?? process.platform) === "win32" ? n.toLowerCase() : n);
    const userWatched = new Map<string, Set<string>>();
    for (const spec of cfg.stores) {
      if (!spec.enabled) continue;
      if (spec.kind === "files") {
        if (spec.scope !== "user") continue;
        for (const u of userDirs(env, registeredInstructions(cfg.instructions, undefined, env))) {
          if (!isDir(u.dir)) continue;
          const allowed = userWatched.get(u.dir) ?? new Set<string>();
          for (const n of u.names) allowed.add(fold(toNativeRel(n).split("/")[0]!));
          userWatched.set(u.dir, allowed);
        }
        continue;
      }
      try {
        const root = expandPath(spec.root, {}, env);
        if (!existsSync(root)) continue;
        const rootKey = `folder:${root}`;
        want.add(rootKey);
        attach(rootKey, root, !linux, (name) => {
          const rel = name ? relative(root, `${root}/${name}`.replace(/\\/g, "/")) : null;
          return counts(spec, root, rel);
        });
        if (!linux) continue;
        for (const folder of listFolders(spec, env)) {
          const key = `folder:${folder}`;
          want.add(key);
          attach(key, folder, false, (name) => {
            const rel = name ? relative(root, `${folder}/${name}`.replace(/\\/g, "/")) : null;
            return counts(spec, root, rel);
          });
        }
      } catch {
        // retried on the next poll tick
      }
    }
    for (const [dir, allowed] of userWatched) {
      const key = `files:${dir}`;
      want.add(key);
      attach(key, dir, false, (name) => {
        if (name === null) return true;
        const base = name.replace(/\\/g, "/").split("/")[0]!;
        return !TEMP.test(base) && allowed.has(fold(base));
      });
    }
    for (const [key, w] of watchers) {
      if (want.has(key)) continue;
      w.close();
      watchers.delete(key);
    }
  };

  const reload = () => {
    const next = opts.reload?.();
    if (!next) return;
    const key = JSON.stringify(next);
    if (loaded === "") loaded = JSON.stringify(cfg);
    if (key === loaded) return;
    loaded = key;
    cfg = next;
    baseMs = pollMs(next);
    intervalMs = baseMs;
    bare = hubBare(next);
    nextFullAt = 0;
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };

  const schedulePoll = () => {
    if (closed) return;
    clearTimer(poll);
    scheduledAt = clock();
    scheduledMs = intervalMs;
    poll = setTimer(() => void tick(), intervalMs);
  };
  const tick = async (force = false) => {
    if (clock() - scheduledAt > 2 * scheduledMs) {
      clearTimer(debounce);
      intervalMs = baseMs;
      force = true;
    }
    try {
      reload();
      refresh();
      if (current && !force) await current;
      else if (force || due()) await trigger();
    } catch {
      // the next tick retries
    }
    schedulePoll();
  };

  const beat = () => {
    if (closed) return;
    const now = clock();
    const woke = now - beatAt > 3 * heartbeatMs;
    beatAt = now;
    heart = setTimer(beat, heartbeatMs);
    if (woke) {
      clearTimer(debounce);
      clearTimer(poll);
      intervalMs = baseMs;
      void tick(true);
    }
  };

  refresh();
  schedulePoll();
  heart = setTimer(beat, heartbeatMs);
  return {
    close() {
      closed = true;
      clearTimer(debounce);
      clearTimer(poll);
      clearTimer(heart);
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
  };
}
