import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, relative, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { builtinAgents, type Env } from "../agents/registry.js";
import { loadDevice, type Checkout } from "../device.js";
import { replaceFileSync } from "../fsedit.js";
import { blockLines, mergeExclude } from "../gitexclude.js";
import { indexStamp, repoAbove } from "../gitindex.js";
import { NAME, CONFIG_DIR_NAME, DEVICE_FILE, POLICY_FILE } from "../name.js";
import { gitPath, trackedPaths } from "../worktrees.js";
import type { MemoryConfig } from "./config.js";
import { isExcluded, isWithin, projectKey, samePath } from "./keys.js";
import { heldReason } from "./guard.js";
import { coveringPath, expandPath, HOME_KEY, parseInstructionSpec, type FileStoreSpec, type FolderStoreSpec, type InstructionSpec, type StoreSpec } from "./spec.js";
import type { FolderEntry, MemoryState } from "./state.js";

export const USER_INSTRUCTIONS: FileStoreSpec = {
  kind: "files", id: "user-instructions", enabled: true, placement: { from: "agent-dirs" }, conflicts: "newer",
};
export const PROJECT_INSTRUCTIONS: FileStoreSpec = {
  kind: "files", id: "project-instructions", enabled: true, placement: { from: "checkouts", worktrees: true }, conflicts: "newer",
};
export const FILES: FileStoreSpec = {
  kind: "files", id: "files", enabled: true, placement: { from: "paths", paths: {} }, conflicts: "newer",
};
export const FILE_STORES: readonly FileStoreSpec[] = [USER_INSTRUCTIONS, PROJECT_INSTRUCTIONS, FILES];

// The paths a placement keyed `key` syncs, for a store placed by paths.
export const listedPaths = (spec: FileStoreSpec, key: string | null | undefined): string[] =>
  spec.placement.from === "paths" && key ? spec.placement.paths[key] ?? [] : [];

const EXCLUDE_MARKER = `${NAME}-memory`;

// A file's path in its folder, with "/" between folders, as the native file.
export const nativeOf = (folder: string, rel: string): string => join(folder, ...rel.split("/"));

type InstructionEntry = { key: string; user?: { dir: string; files: string[] }; project: string[] };

// Read [agents.<id>.instructions] from enplace.toml when present, then overlay memory.toml [instructions.<id>].
export function registeredInstructions(
  fromMemory: Record<string, InstructionSpec> = {},
  policyRepo?: string,
  env?: Env,
): Record<string, InstructionSpec> {
  const out: Record<string, InstructionSpec> = {};
  let repo = policyRepo;
  if (repo === undefined) {
    try {
      const home = env?.HOME ?? env?.USERPROFILE;
      repo = (home ? loadDevice(join(home, ".config", CONFIG_DIR_NAME, DEVICE_FILE)) : loadDevice()).repo;
    } catch {
      repo = undefined;
    }
  }
  if (repo) {
    try {
      const doc = parseToml(readFileSync(join(repo, POLICY_FILE), "utf8")) as Record<string, unknown>;
      const agents = doc.agents;
      if (typeof agents === "object" && agents !== null && !Array.isArray(agents)) {
        for (const [id, entry] of Object.entries(agents as Record<string, unknown>)) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
          const raw = (entry as Record<string, unknown>).instructions;
          if (raw === undefined) continue;
          try {
            out[id] = parseInstructionSpec(id, raw, false);
          } catch {
            // invalid policy entries are reported by policy sync; memory sync skips them cleanly
          }
        }
      }
    } catch {
      // missing or unreadable enplace.toml leaves built-ins plus memory.toml [instructions.*]
    }
  }
  for (const [id, spec] of Object.entries(fromMemory)) out[id] = spec;
  return out;
}

type Ranked = InstructionEntry & { rank: number; base?: { dir: string; files: string[] } };

// Built-in claims on a dir outrank registered ones; among registered entries the earlier one (policy, then memory.toml) wins.
function resolveInstructions(env: Env, extra: Record<string, InstructionSpec>): { entries: InstructionEntry[]; conflicts: { id: string; error: string }[] } {
  const map = new Map<string, Ranked>();
  for (const a of Object.values(builtinAgents(env))) {
    if (!a.instructions) continue;
    map.set(a.id, {
      key: a.id,
      ...(a.instructions.user ? { user: a.instructions.user } : {}),
      project: a.instructions.project,
      rank: 0,
    });
  }
  for (const [id, spec] of Object.entries(extra)) {
    if (!spec.enabled) {
      map.delete(id);
      continue;
    }
    const prior = map.get(id);
    const user = spec.user ?? prior?.user;
    const project = spec.project ?? prior?.project ?? [];
    map.set(id, {
      key: id, ...(user ? { user } : {}), project,
      rank: spec.user ? 1 : prior?.rank ?? 1,
      ...(spec.user && prior?.user ? { base: prior.user } : {}),
    });
  }

  // Two entries on one dir would share a folder id downstream and the later one would overwrite the earlier, so the loser's user placement is dropped.
  const dirOf = (u: { dir: string }) => normalize(expandPath(u.dir, {}, env));
  const owners: { dir: string; id: string; user: { dir: string; files: string[] } }[] = [];
  const conflicts: { id: string; error: string }[] = [];
  const claim = (e: Ranked, user: { dir: string; files: string[] }) => {
    const hit = owners.find((o) => samePath(o.dir, dirOf(user)));
    if (!hit) {
      owners.push({ dir: dirOf(user), id: e.key, user });
      return true;
    }
    if (user === e.user) {
      conflicts.push({
        id: `instructions.${e.key}`,
        error: `user.dir ${user.dir} is already used by ${hit.id}; add the file to [instructions.${hit.id}] instead (its user.files replaces the list, so keep ${hit.user.files.join(", ")} and add the new file)`,
      });
    }
    return false;
  };
  for (const e of [...map.values()].sort((a, b) => a.rank - b.rank)) {
    if (!e.user || claim(e, e.user)) continue;
    if (e.base && claim(e, e.base)) e.user = e.base;
    else delete e.user;
  }
  return { entries: [...map.values()].map(({ key, user, project }) => ({ key, ...(user ? { user } : {}), project })), conflicts };
}

function instructionEntries(env: Env, extra: Record<string, InstructionSpec> = {}): InstructionEntry[] {
  return resolveInstructions(env, extra).entries;
}

// Registered entries whose user.dir another entry already holds; reported as store errors by id `instructions.<id>`.
export const instructionConflicts = (env: Env, extra: Record<string, InstructionSpec> = {}): { id: string; error: string }[] =>
  resolveInstructions(env, extra).conflicts;

export function userDirs(env: Env, extra: Record<string, InstructionSpec> = {}): { key: string; dir: string; names: string[] }[] {
  return instructionEntries(env, extra).flatMap((a) =>
    a.user ? [{ key: a.key, dir: normalize(expandPath(a.user.dir, {}, env)), names: a.user.files }] : [],
  );
}

// A project placement leaves out natives that belong to a user placement (~ or ~/.claude checked out as a repo).
function allowlist(
  spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, env: Env, extra: Record<string, InstructionSpec> = {},
): string[] {
  const users = userDirs(env, extra);
  if (spec.placement.from === "agent-dirs") return users.find((u) => u.key === entry.key)?.names ?? [];
  const taken = users.flatMap((u) => u.names.map((n) => nativeOf(u.dir, n)));
  const names = [...new Set(instructionEntries(env, extra).flatMap((a) => a.project))];
  return names.filter((n) => !taken.some((t) => samePath(t, nativeOf(entry.folder, n))));
}

// The names a placement may hold. A listed path never takes a name an instruction store owns, so each native has one store.
function owns(
  spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, env: Env, extra: Record<string, InstructionSpec> = {}, claimed: readonly string[] = [],
): (name: string) => boolean {
  if (spec.placement.from !== "paths") {
    const allowed = new Set(allowlist(spec, entry, env, extra));
    return (n) => allowed.has(n);
  }
  const paths = listedPaths(spec, entry.key);
  const instructions = new Set(allowlist(PROJECT_INSTRUCTIONS, entry, env, extra));
  const taken = userDirs(env, extra).flatMap((u) => u.names.map((n) => nativeOf(u.dir, n)));
  return (n) => {
    const native = nativeOf(entry.folder, n);
    return coveringPath(paths, n) !== undefined && !n.split("/").includes(".git") && !instructions.has(n) &&
      !taken.some((t) => samePath(t, native)) && !claimed.some((root) => isWithin(root, native));
  };
}

// Every plain file under a listed path; a folder holding .git is another checkout or a worktree and keeps its own files.
function filesAt(folder: string, rel: string, out: string[], claimed: readonly string[]): void {
  const kind = nativeKind(folder, rel);
  if (kind === "file") out.push(rel);
  if (kind !== "dir") return;
  const dir = join(folder, ...rel.split("/"));
  if (claimed.some((root) => samePath(root, dir))) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  if (names.includes(".git")) return;
  for (const n of names) if (!TEMP.test(n)) filesAt(folder, `${rel}/${n}`, out, claimed);
}

const TEMP = /^\..+\.enplace-\d+\.tmp$/;

// The owned names that are plain files in the placement now.
function presentNames(
  spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, env: Env, extra: Record<string, InstructionSpec> = {}, claimed: readonly string[] = [],
): string[] {
  if (spec.placement.from !== "paths") return allowlist(spec, entry, env, extra).filter((n) => nativeKind(entry.folder, n) === "file");
  const rels: string[] = [];
  for (const p of listedPaths(spec, entry.key)) filesAt(entry.folder, p, rels, claimed);
  const own = owns(spec, entry, env, extra, claimed);
  return [...new Set(rels)].filter(own);
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// The roots of enabled whole-folder stores; a listed path never syncs a file under one, so each file has one store.
export const claimedRoots = (stores: readonly StoreSpec[], env: Env): string[] =>
  stores.filter((s): s is FolderStoreSpec => s.kind === "folders" && s.enabled).map((s) => normalize(expandPath(s.root, {}, env)));

// Whether a store's folders include checkouts, so a caller needs the device's checkouts.
export const usesCheckouts = (spec: FileStoreSpec): boolean => spec.placement.from !== "agent-dirs";

// The project keys (other than home) a paths store lists. With none, no checkout can place, so none is keyed.
export function listedProjectKeys(spec: FileStoreSpec): string[] {
  const { placement } = spec;
  if (placement.from !== "paths") return [];
  return Object.keys(placement.paths).filter((k) => k !== HOME_KEY && placement.paths[k]!.length > 0);
}

const homeOf = (env: Env) => normalize(env.HOME ?? env.USERPROFILE ?? homedir());

// A path store places only the main checkout, since a worktree is a throwaway copy of the code, and places home under "~".
export function placements(
  spec: FileStoreSpec, env: Env, checkouts: Checkout[], extra: Record<string, InstructionSpec> = {},
): { folder: string; key?: string; project?: string }[] {
  const { placement } = spec;
  if (placement.from === "agent-dirs") return userDirs(env, extra).filter((u) => isDir(u.dir)).map((u) => ({ folder: u.dir, key: u.key }));
  const seen = new Set<string>();
  const out: { folder: string; key?: string; project?: string }[] = [];
  if (placement.from === "paths" && placement.paths[HOME_KEY]?.length) out.push({ folder: homeOf(env), key: HOME_KEY });
  for (const c of placement.from === "paths" && listedProjectKeys(spec).length === 0 ? [] : checkouts) {
    const project = normalize(c.path);
    const dirs = placement.from === "checkouts" && placement.worktrees && c.worktrees.length ? c.worktrees : [c.path];
    for (const wt of dirs) {
      const folder = normalize(wt);
      if (seen.has(folder)) continue;
      seen.add(folder);
      out.push({ folder, project });
    }
  }
  return out;
}

function nativeKind(folder: string, name: string): "file" | "dir" | "link" | "none" {
  const parts = name.split("/");
  let p = folder;
  for (const [i, part] of parts.entries()) {
    p = join(p, part);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return "none";
    }
    if (st.isSymbolicLink()) return "link";
    if (i === parts.length - 1) return st.isFile() ? "file" : st.isDirectory() ? "dir" : "none";
  }
  return "none";
}

// A listed path's synced names are found through the manifest, since a deleted file must still read as a deletion.
function slotNames(
  spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, state: MemoryState, env: Env, extra: Record<string, InstructionSpec>, claimed: readonly string[],
): string[] {
  if (spec.placement.from !== "paths") return allowlist(spec, entry, env, extra);
  const own = owns(spec, entry, env, extra, claimed);
  const prefix = entry.folder.endsWith(sep) ? entry.folder : entry.folder + sep;
  const synced = Object.keys(state.manifest)
    .filter((m) => m.startsWith(prefix))
    .map((m) => relative(entry.folder, m).split(sep).join("/"))
    .filter(own);
  return [...new Set([...presentNames(spec, entry, env, extra, claimed), ...synced])];
}

export interface HeldFile {
  store: string;
  file: string;
  reason: string;
}

// Owned names that exist here or were synced here; a symlinked one (CLAUDE.md -> AGENTS.md) is no slot and loses its base.
export function candidates(
  spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, state: MemoryState, env: Env, extra: Record<string, InstructionSpec> = {},
  claimed: readonly string[] = [],
): string[] {
  return slotNames(spec, entry, state, env, extra, claimed).filter((n) => {
    const native = nativeOf(entry.folder, n);
    const kind = nativeKind(entry.folder, n);
    if (kind === "link") delete state.manifest[native];
    return kind === "file" || (kind === "none" && state.manifest[native] !== undefined);
  });
}

// The names the credential guard holds back in a folder; check-store previews them, and copy in skips them.
function holdBack(spec: FileStoreSpec, folder: string, names: string[], held: HeldFile[]): string[] {
  return names.filter((n) => {
    const native = nativeOf(folder, n);
    const reason = nativeKind(folder, n) === "file" ? heldReason(native, n) : null;
    if (reason !== null) held.push({ store: spec.id, file: native, reason });
    return reason === null;
  });
}

// Tracked status only changes with the index, so a pass reuses the answer until the index file is rewritten.
const trackedCache = new Map<string, { stamp: string; free: Set<string> }>();

// The names under folder that git does not track; "failed" when git could not tell, so the caller fails closed.
export async function untracked(folder: string, names: string[]): Promise<Set<string> | "failed"> {
  if (names.length === 0) return new Set();
  const top = repoAbove(folder);
  if (top === null) return new Set(names);
  const stamp = indexStamp(top);
  const id = `${folder}\0${names.join("\0")}`;
  const hit = trackedCache.get(id);
  if (stamp !== null && hit?.stamp === stamp) return hit.free;
  const natives = names.map((n) => nativeOf(folder, n));
  const tracked = await trackedPaths(folder, natives);
  if (tracked === null) return "failed";
  const free = new Set(names.filter((_, i) => !tracked.has(natives[i]!)));
  if (stamp !== null) trackedCache.set(id, { stamp, free });
  return free;
}

// A created file is listed in info/exclude so it stays out of `git status` and a pull that starts tracking it can replace it.
async function excludeCreated(root: string, name: string): Promise<void> {
  const file = await gitPath(root, "info/exclude");
  let current = "";
  try {
    current = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = mergeExclude(current, [...blockLines(current, EXCLUDE_MARKER), `/${name}`], EXCLUDE_MARKER);
  if (next === current) return;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${NAME}-${process.pid}`;
  try {
    writeFileSync(tmp, next);
    replaceFileSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

export interface FileHooks {
  writable: (entry: FolderEntry, names: string[]) => Promise<Set<string>>;
  beforeCreate: (entry: FolderEntry, name: string) => Promise<void>;
}

// copyOut's guard: git can start tracking a name during the exchange, so it is checked again right before the writes.
export function fileHooks(
  spec: FileStoreSpec, env: Env, onUnchecked: (folder: string) => void, extra: Record<string, InstructionSpec> = {}, claimed: readonly string[] = [],
): FileHooks {
  return {
    writable: async (entry, names) => {
      const own = owns(spec, entry, env, extra, claimed);
      const free = await untracked(entry.folder, names.filter((n) => own(n) && nativeKind(entry.folder, n) !== "link"));
      if (free !== "failed") return free;
      onUnchecked(entry.folder);
      return new Set();
    },
    beforeCreate: (entry, name) => {
      const top = repoAbove(entry.folder);
      return top !== null && samePath(top, entry.folder) ? excludeCreated(entry.folder, name) : Promise.resolve();
    },
  };
}

export interface CheckedPlacement {
  folder: string;
  key: string | null;
  syncs: string[];
  tracked: string[];
  held?: { file: string; reason: string }[];
  unchecked?: true;
}

export async function checkFileStore(spec: FileStoreSpec, cfg: MemoryConfig, env: Env, checkouts: Checkout[]): Promise<CheckedPlacement[]> {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const extra = cfg.instructions ?? {};
  const out: CheckedPlacement[] = [];
  for (const p of placements(spec, env, checkouts, extra)) {
    // A listed path belongs to one project, so its checkout's key comes first.
    const keyOf = () => isExcluded(p.folder, cfg.excludePaths, env) ? null : projectKey(p.project ?? p.folder, home).catch(() => null);
    const early = spec.placement.from === "paths" && p.key === undefined ? await keyOf() : undefined;
    if (spec.placement.from === "paths" && listedPaths(spec, p.key ?? early).length === 0) continue;
    const present = presentNames(spec, { folder: p.folder, key: p.key ?? early ?? null }, env, extra, claimedRoots(cfg.stores, env));
    if (present.length === 0 && p.key === undefined) continue;
    const key = p.key ?? (early !== undefined ? early : await keyOf());
    const free = key === null ? new Set<string>() : await untracked(p.folder, present);
    if (free === "failed") out.push({ folder: p.folder, key, syncs: [], tracked: [], unchecked: true });
    else {
      const held: HeldFile[] = [];
      const syncs = holdBack(spec, p.folder, present.filter((n) => free.has(n)), held);
      out.push({
        folder: p.folder, key, syncs, tracked: key === null ? [] : present.filter((n) => !free.has(n)),
        ...(held.length ? { held: held.map(({ file, reason }) => ({ file: relative(p.folder, file).split(sep).join("/"), reason })) } : {}),
      });
    }
  }
  return out;
}
