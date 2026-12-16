import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import type { Env } from "../agents/registry.js";
import type { Checkout } from "../device.js";
import type { NeedsYou } from "../output.js";
import type { MemoryConfig } from "./config.js";
import { forgetFolder } from "./copy.js";
import { candidates, claimedRoots, instructionConflicts, listedPaths, listedProjectKeys, nativeOf, placements, untracked, usesCheckouts } from "./files.js";
import { isExcluded, isWithin, projectKey, samePath } from "./keys.js";
import { expandPath, type FileStoreSpec, type FolderStoreSpec, type StoreSpec } from "./spec.js";
import type { FolderEntry, MemoryState } from "./state.js";
import { cachedRoot, folderFor, listFolders, newPass, projectOf, type DiscoverPass } from "./strategies.js";

const UNRESOLVED_AFTER_MS = 10 * 60_000;
const RECHECK_MS = 5 * 60_000;

export interface Discovery {
  stores: Record<string, FolderEntry[]>;
  skipped: { id: string; error: string; absent?: boolean }[];
  unchecked: { store: string; folder: string }[];
}

const recent = (f: FolderEntry, now: Date) => f.lastChecked !== undefined && now.getTime() - Date.parse(f.lastChecked) < RECHECK_MS;

const keyFor = (root: string, cfg: MemoryConfig, env: Env, home: string, pass: DiscoverPass): Promise<string | null> => {
  if (isExcluded(root, cfg.excludePaths, env)) return Promise.resolve(null);
  let key = pass.keys.get(root);
  if (!key) pass.keys.set(root, (key = projectKey(root, home)));
  return key;
};

// A project's key changes when its remote does; copy in then treats the folder as new under the new key.
async function recheck(
  spec: StoreSpec, prior: FolderEntry & { project: string }, state: MemoryState, cfg: MemoryConfig, env: Env, home: string, now: Date, pass: DiscoverPass,
): Promise<FolderEntry> {
  let key: string | null;
  try {
    key = await keyFor(prior.project, cfg, env, home, pass);
  } catch {
    return prior;
  }
  const lastChecked = now.toISOString();
  if (key === null) return { ...prior, key: null, status: "excluded", lastChecked };
  if (key === prior.key) return { ...prior, lastChecked };
  forgetFolder(state, spec, prior);
  return { ...prior, key, lastChecked, rekeyed: true, ...(prior.key !== null ? { formerKey: prior.formerKey ?? prior.key } : {}) };
}

// A session run in a worktree leaves no transcript naming the main checkout, so a folder named for exactly one known checkout belongs to it.
async function checkoutFor(
  spec: FolderStoreSpec, folder: string, env: Env, checkouts: () => Promise<Checkout[]>, pass: DiscoverPass,
): Promise<string | null> {
  let slots = pass.checkoutFolders.get(spec.id);
  if (!slots) {
    slots = (async () => {
      const out: { folder: string; root: string }[] = [];
      for (const c of await checkouts().catch(() => [])) {
        for (const root of [c.path, ...c.worktrees]) {
          const f = await folderFor(spec, root, env).catch(() => null);
          if (f !== null) out.push({ folder: normalize(f), root: normalize(root) });
        }
      }
      return out;
    })();
    pass.checkoutFolders.set(spec.id, slots);
  }
  const roots = (await slots).filter((s) => samePath(s.folder, normalize(folder))).map((s) => s.root);
  return roots.length > 0 && roots.every((r) => samePath(r, roots[0]!)) ? roots[0]! : null;
}

async function resolve(
  spec: FolderStoreSpec, folder: string, prior: FolderEntry | undefined, cfg: MemoryConfig, env: Env, home: string,
  rootOf: (p: string) => Promise<string>, now: Date, pass: DiscoverPass, checkouts: () => Promise<Checkout[]>,
): Promise<FolderEntry> {
  const entry: FolderEntry = {
    store: spec.id, folder, key: null, status: "pending", firstSeen: prior?.firstSeen ?? now.toISOString(), lastChecked: now.toISOString(),
  };
  const found = (await projectOf(spec, folder, env, undefined, rootOf, pass)) ?? (await checkoutFor(spec, folder, env, checkouts, pass));
  if (found === null) return entry;
  const root = normalize(await rootOf(found));
  entry.project = root;
  const key = await keyFor(root, cfg, env, home, pass).catch(() => undefined);
  if (key === undefined) return entry;
  if (key === null) return { ...entry, status: "excluded" };
  if (!existsSync(root)) return { ...entry, status: "gone" };
  return { ...entry, key, status: "mapped" };
}

// A tracked name is no slot and loses its base, so its copy never reads as a deletion; a failed check fails closed.
async function fileEntries(
  spec: FileStoreSpec, state: MemoryState, cfg: MemoryConfig, env: Env, home: string, checkouts: Checkout[], now: Date, pass: DiscoverPass,
  unchecked: Discovery["unchecked"],
): Promise<Record<string, FolderEntry>> {
  const next: Record<string, FolderEntry> = {};
  const extra = cfg.instructions ?? {};
  for (const { folder, key: fixed, project: mainRoot } of placements(spec, env, checkouts, extra)) {
    const id = `${spec.id}:${folder}`;
    const prior = state.folders[id];
    const keyRoot = mainRoot ?? folder;
    // A listed path belongs to one project, so a checkout whose project lists none is no placement.
    let known = fixed ?? null;
    if (spec.placement.from === "paths" && fixed === undefined) {
      known = prior?.status === "mapped" && recent(prior, now) ? prior.key : await keyFor(keyRoot, cfg, env, home, pass).catch(() => null);
      if (listedPaths(spec, known).length === 0) continue;
    }
    const names = candidates(spec, { folder, key: known }, state, env, extra, claimedRoots(cfg.stores, env));
    const base = { store: spec.id, folder, firstSeen: prior?.firstSeen ?? now.toISOString(), lastChecked: now.toISOString() };
    let entry: FolderEntry;
    if (fixed !== undefined) entry = { ...base, key: fixed, status: "mapped" };
    else if (prior?.status === "mapped" && prior.project !== undefined) {
      entry = recent(prior, now) ? prior : await recheck(spec, { ...prior, project: prior.project }, state, cfg, env, home, now, pass);
    } else if (prior !== undefined && recent(prior, now)) entry = prior;
    else if (names.length || prior) {
      const key = isExcluded(folder, cfg.excludePaths, env) ? null : await keyFor(keyRoot, cfg, env, home, pass).catch(() => undefined);
      if (key === undefined) continue;
      entry = { ...base, key, status: key === null ? "excluded" : "mapped", project: keyRoot };
    } else continue;
    if (entry.status === "mapped") {
      const free = await untracked(folder, names);
      if (free === "failed") unchecked.push({ store: spec.id, folder });
      else for (const n of names) if (!free.has(n)) delete state.manifest[nativeOf(folder, n)];
      entry = { ...entry, names: free === "failed" ? [] : names.filter((n) => free.has(n)) };
    }
    next[id] = entry;
  }
  return next;
}

async function folderEntries(
  spec: FolderStoreSpec, state: MemoryState, cfg: MemoryConfig, env: Env, home: string, now: Date, pass: DiscoverPass,
  checkouts: () => Promise<Checkout[]>,
): Promise<Record<string, FolderEntry>> {
  const present = listFolders(spec, env);
  const known = Object.values(state.folders).filter((f) => f.store === spec.id).length;
  const listed = known === present.length && present.every((f) => state.folders[`${spec.id}:${f}`] !== undefined);
  const next: Record<string, FolderEntry> = {};
  for (const folder of present) {
    const id = `${spec.id}:${folder}`;
    const prior = state.folders[id];
    if (isExcluded(folder, cfg.excludeFolders, env)) {
      next[id] = { store: spec.id, folder, key: null, status: "excluded", firstSeen: prior?.firstSeen ?? now.toISOString() };
    } else if (prior?.status === "mapped" && prior.project !== undefined) {
      if (!existsSync(prior.project)) next[id] = { ...prior, key: null, status: "gone" };
      else if (recent(prior, now)) next[id] = prior;
      else next[id] = await recheck(spec, { ...prior, project: prior.project }, state, cfg, env, home, now, pass);
    } else if (listed && prior !== undefined && recent(prior, now)) {
      next[id] = prior;
    } else {
      next[id] = await resolve(spec, folder, prior, cfg, env, home, cachedRoot, now, pass, checkouts);
    }
  }
  return next;
}

export type CheckoutsByKey = () => Promise<Map<string, { mains: string[] }>>;

// A paths store needs only the checkouts of the projects it lists; keys resolved once per scan spare keying every other checkout each pass.
async function checkoutsFor(
  spec: FileStoreSpec, checkouts: () => Promise<Checkout[]>, byKey: CheckoutsByKey | undefined,
): Promise<Checkout[]> {
  if (!usesCheckouts(spec)) return [];
  if (spec.placement.from !== "paths") return checkouts();
  const keys = listedProjectKeys(spec);
  if (keys.length === 0) return [];
  const found = await checkouts();
  if (!byKey) return found;
  const index = await byKey();
  const mains = keys.flatMap((k) => index.get(k)?.mains ?? []);
  return found.filter((c) => mains.some((m) => samePath(m, c.path)));
}

export async function discover(
  cfg: MemoryConfig, state: MemoryState, env: Env, now: Date, checkouts: () => Promise<Checkout[]> = async () => [], byKey?: CheckoutsByKey,
): Promise<Discovery> {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const result: Discovery = { stores: {}, skipped: [...cfg.storeErrors], unchecked: [] };
  if (cfg.stores.some((s) => s.enabled && s.kind === "files")) result.skipped.push(...instructionConflicts(env, cfg.instructions ?? {}));
  const pass = newPass();

  for (const spec of cfg.stores) {
    if (!spec.enabled) continue;
    try {
      let next: Record<string, FolderEntry>;
      let storeRoot: string | null = null;
      if (spec.kind === "files") {
        const found = await checkoutsFor(spec, checkouts, byKey);
        next = await fileEntries(spec, state, cfg, env, home, found, now, pass, result.unchecked);
      } else {
        const root = expandPath(spec.root, {}, env);
        if (!existsSync(root)) {
          result.skipped.push({ id: spec.id, error: `store root ${root} does not exist`, absent: true });
          continue;
        }
        storeRoot = normalize(root);
        next = await folderEntries(spec, state, cfg, env, home, now, pass, checkouts);
      }
      // The device pins the store's root, so a folder mapped under another root is stale (and may alias one under this root).
      for (const [id, f] of Object.entries(state.folders)) if (f.store === spec.id) delete state.folders[id];
      Object.assign(state.folders, next);
      result.stores[spec.id] = Object.values(next);
    } catch (e) {
      result.skipped.push({ id: spec.id, error: (e as Error).message });
    }
  }
  return result;
}

function holdsFile(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((e) => e.isFile() || (e.isDirectory() && holdsFile(join(dir, e.name))));
  } catch {
    return false;
  }
}

// An agent leaves empty folders behind for projects it never wrote memory for; with nothing to sync there is nothing to ask about.
export function unresolvedNeedsYou(state: MemoryState, now: Date): NeedsYou[] {
  return Object.values(state.folders)
    .filter((f) => f.status === "pending" && now.getTime() - Date.parse(f.firstSeen) >= UNRESOLVED_AFTER_MS && holdsFile(f.folder))
    .map((f) => ({
      reason_code: "memory_folder_unresolved",
      action: `Memory folder ${f.folder} has no known project yet; open a session in its project, delete the folder, or add it to [exclude].folders in memory.toml.`,
      agent: f.store,
      scope: f.folder,
    }));
}
