import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, sep } from "node:path";
import type { Env } from "../agents/registry.js";
import { replaceFileSync } from "../fsedit.js";
import { listedPaths, usesCheckouts, type FileHooks, type HeldFile } from "./files.js";
import { clonePath, encodeKey, isKeyOf, keyDir, splitClonePath } from "./layout.js";
import { recordDeletion } from "./deleted.js";
import { credentialDir, heldReasonFor, MAX_PERSONAL_BYTES } from "./guard.js";
import { matchGlob } from "./glob.js";
import { samePath } from "./keys.js";
import { isText, merge3, mergeIndex } from "./merge.js";
import type { StoreSpec } from "./spec.js";
import type { FolderEntry, MemoryState } from "./state.js";
import { folderFor } from "./strategies.js";

// state.manifest: native file path -> sha256 of the content last copied to or from it, so each native folder is guarded on its own.

const TEMP = /^\..+\.enplace-\d+\.tmp$/;

const slashes = (p: string) => p.replace(/\\/g, "/");
const at = (base: string, rel: string) => join(base, ...rel.split("/"));
const hashOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const sha = (file: string): string | null => {
  try {
    return hashOf(readFileSync(file));
  } catch {
    return null;
  }
};
// The manifest's files that are not on disk now. A pass takes this once, so the per-store checks do not each read every file.
export function missingFiles(state: MemoryState): Set<string> {
  return new Set(Object.keys(state.manifest).filter((m) => {
    try {
      return !statSync(m).isFile();
    } catch {
      return true;
    }
  }));
}

const skip = (spec: StoreSpec, rel: string) =>
  spec.kind === "folders" && (TEMP.test(basename(rel)) || spec.exclude.some((p) => matchGlob(p, rel) || matchGlob(p, basename(rel))));

// A native file read once per pass: the guard scans these bytes and copy in copies the same bytes, so nothing unchecked syncs.
type Snapshot = { data: Buffer } | { data: null; held?: string };
function snapshot(file: string): Snapshot {
  let st;
  try {
    st = statSync(file);
  } catch {
    return { data: null };
  }
  if (!st.isFile()) return { data: null };
  if (st.size > MAX_PERSONAL_BYTES) return { data: null, held: `it is larger than ${MAX_PERSONAL_BYTES / 1024 / 1024} MiB` };
  try {
    return { data: readFileSync(file) };
  } catch {
    return { data: null, held: "it could not be read" };
  }
}

// Commit times have one-second resolution, so a tie goes to the clone.
export const isNewer = (nativeMs: number, cloneMs: number) => Math.floor(nativeMs / 1000) > Math.floor(cloneMs / 1000);

function filesUnder(dir: string, onLink: (rel: string) => void, prefix = ""): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.isSymbolicLink()) onLink(`${prefix}${e.name}`);
    if (e.isDirectory()) return filesUnder(join(dir, e.name), onLink, `${prefix}${e.name}/`);
    return e.isFile() ? [`${prefix}${e.name}`] : [];
  });
}

const namesIn = (dir: string) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
};

function linked(base: string, rel: string): boolean {
  let p = base;
  for (const part of rel.split("/")) {
    p = join(p, part);
    try {
      if (lstatSync(p).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function mappedByKey(state: MemoryState, spec: StoreSpec): Map<string, FolderEntry[]> {
  const out = new Map<string, FolderEntry[]>();
  for (const f of Object.values(state.folders)) {
    if (f.store !== spec.id || f.status !== "mapped" || f.key === null) continue;
    out.set(f.key, [...(out.get(f.key) ?? []), f]);
  }
  return out;
}

function writeAtomic(file: string, data: Buffer, expect?: string | null): boolean {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.enplace-${process.pid}.tmp`);
  const unchanged = () => expect === undefined || sha(file) === expect;
  try {
    writeFileSync(tmp, data);
    // a write landing between this check and the rename is still lost
    if (!unchanged() || !replaceFileSync(tmp, file, { stillCurrent: unchanged })) {
      rmSync(tmp, { force: true });
      return false;
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

function removeAtomic(file: string, expect: string | null): boolean {
  if (sha(file) !== expect) return false;
  rmSync(file);
  return true;
}

const stamp = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const mtime = (file: string) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};
const prefixOf = (folder: string) => (folder.endsWith(sep) ? folder : folder + sep);

// A file store's folder can be ~ or a checkout holding other stores' folders, so it owns only its own names, never a prefix.
function manifestOf(state: MemoryState, spec: Pick<StoreSpec, "kind">, entry: FolderEntry): string[] {
  if (spec.kind === "files") return (entry.names ?? []).map((n) => at(entry.folder, n)).filter((m) => state.manifest[m] !== undefined);
  const prefix = prefixOf(entry.folder);
  return Object.keys(state.manifest).filter((m) => m.startsWith(prefix));
}

const hasManifest = (state: MemoryState, spec: StoreSpec, entry: FolderEntry) => manifestOf(state, spec, entry).length > 0;

function slotsOf(spec: StoreSpec, entry: FolderEntry, state: MemoryState, onLink: (rel: string) => void): string[] {
  if (spec.kind === "files") return entry.names ?? [];
  const prefix = prefixOf(entry.folder);
  return [...filesUnder(entry.folder, onLink), ...manifestOf(state, spec, entry).map((m) => slashes(m.slice(prefix.length)))];
}

export function forgetFolder(state: MemoryState, spec: Pick<StoreSpec, "kind">, entry: FolderEntry): void {
  for (const m of manifestOf(state, spec, entry)) delete state.manifest[m];
}

export function forgetManifest(state: MemoryState, spec: Pick<StoreSpec, "id" | "kind">): void {
  for (const f of Object.values(state.folders)) if (f.store === spec.id) forgetFolder(state, spec, f);
}

export function conflictPath(clone: string, store: string, key: string, file: string, device: string, now: Date): string {
  const who = device.replace(/[^A-Za-z0-9_-]/g, "-") || "unknown";
  const stem = `${[".conflicts", store, ...(key ? [encodeKey(key)] : []), file].join("/")}.${who}.${stamp(now)}`;
  let rel = `${stem}.md`;
  for (let n = 2; existsSync(at(clone, rel)); n++) rel = `${stem}.${n}.md`;
  return rel;
}

// A re-keyed device records its old key's successor, so devices holding that key follow it and devices still mapping it report the split.
const retiredFile = (clone: string, store: string, key: string) => at(clone, `.retired/${store}/${encodeKey(key)}.key`);

export function successorOf(clone: string, store: string, key: string): string | null {
  const seen = new Set([key]);
  let cur = key;
  for (;;) {
    let next: string;
    try {
      next = readFileSync(retiredFile(clone, store, cur), "utf8").trim();
    } catch {
      break;
    }
    if (!next || seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  return cur === key ? null : cur;
}

export interface CloneHistory {
  lastChanged: (cloneRel: string) => Promise<number | null>;
  hadVersion: (cloneRel: string, data: Buffer) => Promise<boolean>;
  readVersion?: (cloneRel: string, sha256: string) => Promise<Buffer | null>;
  onEditTime?: (cloneRel: string, mtimeMs: number) => void;
}

export interface Collision {
  store: string;
  key: string;
  file: string;
  base?: string | null;
  native: string | null;
  nativeTime: number | null;
  clone: string;
  // set when the clone side is another local holder's edit, not the synced clone history
  theirsDevice?: string;
  theirsTime?: number;
}

// A project folder, or an instruction file missing from some or all of its holders, which copy in did not read as deletions.
// A file gone from some of a key's worktrees on this device, which copy in did not read as a deletion.
export interface Emptied {
  store: string;
  key: string;
  folders: string[];
  file: string;
  clonePath: string;
}

const identityOf = (dir: string): string | null => {
  try {
    const st = statSync(dir);
    return st.isDirectory() ? `${st.ino}:${Math.round(st.birthtimeMs)}` : null;
  } catch {
    return null;
  }
};

// The folders whose replacement or removal voids the records of the files under them: the placement folder, and each listed folder.
function anchorsOf(spec: StoreSpec, entry: FolderEntry): string[] {
  const listed = spec.kind === "files" ? listedPaths(spec, entry.key).map((p) => at(entry.folder, p)) : [];
  return [entry.folder, ...listed];
}

// Deleting files deletes them everywhere; removing or replacing the folder they sit in does not. A folder that is gone, or is a new
// folder at the same path, drops the records of the files synced under it, so its missing files are not deletions and copy out writes them back.
function settleAnchor(state: MemoryState, dir: string): void {
  const now = identityOf(dir);
  const was = state.anchors[dir];
  if (was !== undefined && now !== was) {
    const prefix = prefixOf(dir);
    for (const m of Object.keys(state.manifest)) if (m.startsWith(prefix)) delete state.manifest[m];
  }
  if (now === null) delete state.anchors[dir];
  else state.anchors[dir] = now;
}

export async function copyIn(
  clone: string, specs: StoreSpec[], state: MemoryState, now: Date, device: string,
  collide?: (c: Collision) => Promise<string | null>,
  history?: CloneHistory,
  settle: () => Promise<void> = async () => {},
  goneAtStart: Set<string> = missingFiles(state),
): Promise<{ changed: string[]; conflicts: string[]; linked: string[]; deleted?: string[]; emptied?: Emptied[]; held?: HeldFile[] }> {
  const held: HeldFile[] = [];
  const deleted: string[] = [];
  // A file counts as deleted only when it was missing before this pass began and is still missing after a pause, so a
  // file an editor is saving (removed, then renamed into place) is not read as a deletion.
  let settled = false;
  const confirmGone = async (files: string[]): Promise<boolean> => {
    if (!files.every((f) => goneAtStart.has(f))) return false;
    if (!settled) {
      settled = true;
      await settle();
    }
    return files.every((f) => sha(f) === null);
  };
  const changed: string[] = [];
  const conflicts: string[] = [];
  const emptied: Emptied[] = [];
  const links = new Set<string>();
  const fileConflict = (store: string, key: string, rel: string, data: Buffer | string) => {
    const path = conflictPath(clone, store, key, rel, device, now);
    writeAtomic(at(clone, path), Buffer.from(data));
    conflicts.push(path);
  };
  const resolve = collide ?? (async (c: Collision) => {
    if (c.native === null) return c.clone;
    fileConflict(c.store, c.key, c.file, c.clone);
    return c.native;
  });

  for (const spec of specs) {
    if (!spec.enabled) continue;
    const mapped = mappedByKey(state, spec);
    for (const [key, folders] of mapped) {
      for (const f of folders) for (const a of anchorsOf(spec, f)) settleAnchor(state, a);
      const rels = new Set<string>();
      for (const f of folders) for (const rel of slotsOf(spec, f, state, (r) => links.add(at(f.folder, r)))) rels.add(rel);
      // The folder index merges last, after fact additions and deletions have landed in the clone.
      const indexLast = (r: string) => (r === spec.index ? 1 : 0);
      for (const rel of [...rels].sort((a, b) => indexLast(a) - indexLast(b) || (a < b ? -1 : a > b ? 1 : 0))) {
        if (skip(spec, rel)) continue;
        // a file store placement where git tracks the name takes no part, so its copy can't read as a deletion
        const holders = spec.kind === "files" ? folders.filter((f) => f.names?.includes(rel)) : folders;
        const cloneRel = clonePath(spec.id, key, rel);
        const cloneFile = at(clone, cloneRel);
        const snaps = new Map(holders.map(({ folder }) => [at(folder, rel), snapshot(at(folder, rel))] as const));
        const dataOf = (file: string): Buffer => snaps.get(file)!.data!;
        // A file that may hold a credential takes no part, so it neither syncs nor reads as a deletion.
        const guarded = [...snaps].flatMap(([file, snap]) => {
          const dir = credentialDir(slashes(file));
          const reason = dir !== null ? `it sits in ${dir}, a folder that holds credentials`
            : snap.data === null ? (snap.held ?? null) : heldReasonFor(rel, snap.data);
          return reason === null ? [] : [{ store: spec.id, file, reason }];
        });
        if (guarded.length) {
          held.push(...guarded);
          continue;
        }
        const unsafe = [cloneFile, ...holders.map((f) => at(f.folder, rel))].filter((_, i) =>
          i === 0 ? linked(clone, cloneRel) : linked(holders[i - 1]!.folder, rel));
        if (unsafe.length) {
          for (const u of unsafe) links.add(u);
          continue;
        }
        const cloneHash = sha(cloneFile);
        const setClone = async (native: Buffer | null, nativeTime: number | null, bases: (string | undefined)[], natives: (string | null)[]) => {
          let keep: Buffer | null = native;
          let merged = false;
          if (cloneHash !== null && !bases.includes(cloneHash)) {
            const cloneData = readFileSync(cloneFile);
            if (!isText(native) || !isText(cloneData)) fileConflict(spec.id, key, rel, cloneData);
            else {
              const baseHash = bases.find((b): b is string => b !== undefined);
              const baseBuf = baseHash && history?.readVersion ? await history.readVersion(cloneRel, baseHash) : null;
              const baseText = baseBuf !== null && isText(baseBuf) ? baseBuf.toString("utf8") : null;
              if (rel !== spec.index && baseText !== null && native !== null) {
                const m = await merge3(baseText, native.toString("utf8"), cloneData.toString("utf8"));
                if (m.ok) {
                  keep = Buffer.from(m.text);
                  merged = true;
                }
              }
              if (!merged) {
                const kept = await resolve({
                  store: spec.id, key, file: rel, ...(baseText !== null ? { base: baseText } : {}),
                  native: native?.toString("utf8") ?? null, nativeTime, clone: cloneData.toString("utf8"),
                });
                keep = kept === null ? null : Buffer.from(kept);
              }
            }
          }
          const keepHash = keep === null ? null : hashOf(keep);
          if (keepHash !== cloneHash) {
            if (keep === null) {
              recordDeletion(clone, cloneRel, readFileSync(cloneFile), device, now);
              rmSync(cloneFile);
              deleted.push(cloneRel);
            }
            else writeAtomic(cloneFile, keep);
            if (keep !== null) history?.onEditTime?.(cloneRel, merged ? now.getTime() : (nativeTime ?? now.getTime()));
          } else if (natives.every((h) => h === keepHash)) return;
          changed.push(cloneRel);
        };
        const versions = holders.map(({ folder }) => {
          const file = at(folder, rel);
          const { data } = snaps.get(file)!;
          return { file, hash: data === null ? null : hashOf(data) };
        });
        const holderHashes = versions.map((v) => v.hash);
        const present = versions.filter((v) => v.hash !== null);
        if (present.length === 0) {
          const bases = versions.map((v) => state.manifest[v.file]);
          if (bases.every((b) => b === undefined)) continue;
          if (!(await confirmGone(versions.filter((v) => state.manifest[v.file] !== undefined).map((v) => v.file)))) continue;
          for (const v of versions) delete state.manifest[v.file];
          await setClone(null, null, bases, holderHashes);
          continue;
        }
        for (const v of present) if (v.hash === cloneHash) state.manifest[v.file] = v.hash!;
        let edits = present
          .filter((v) => v.hash !== cloneHash && v.hash !== state.manifest[v.file])
          .map((v) => ({ ...v, hash: v.hash!, mtime: mtime(v.file) }))
          .sort((x, y) => y.mtime - x.mtime);

        // With no manifest base, a native copy of a version the clone already had is stale unless it was written after the clone's latest change.
        const unbased = edits.filter((v) => state.manifest[v.file] === undefined);
        const cloneChangedAt = unbased.length && history ? await history.lastChanged(cloneRel) : null;
        if (cloneChangedAt !== null) {
          const stale: typeof unbased = [];
          for (const v of unbased) {
            if (!isNewer(v.mtime, cloneChangedAt) && (await history!.hadVersion(cloneRel, dataOf(v.file)))) stale.push(v);
          }
          const filed = new Set<string>();
          for (const v of stale) {
            state.manifest[v.file] = v.hash;
            // A live clone fast-forwards the stale native copy in copy out; a deleted one archives the native copy.
            if (cloneHash === null && !filed.has(v.hash)) fileConflict(spec.id, key, rel, dataOf(v.file));
            filed.add(v.hash);
          }
          if (stale.length) changed.push(cloneRel);
          edits = edits.filter((v) => !stale.includes(v));
        }

        if (edits.length === 0) {
          const gone = versions.filter((v) => v.hash === null && state.manifest[v.file] !== undefined);
          if (gone.length && present.every((v) => v.hash === state.manifest[v.file])) {
            // A project file missing from only some holders (a cleaned worktree) is restored there, not deleted from the rest.
            if (spec.kind === "files" && spec.placement.from === "checkouts" && spec.placement.worktrees && cloneHash !== null) {
              for (const v of gone) delete state.manifest[v.file];
              emptied.push({ store: spec.id, key, folders: gone.map((v) => holders[versions.indexOf(v)]!.folder), file: rel, clonePath: cloneRel });
              continue;
            }
            if (!(await confirmGone(gone.map((v) => v.file)))) continue;
            const bases = gone.map((v) => state.manifest[v.file]);
            for (const v of gone) delete state.manifest[v.file];
            await setClone(null, null, bases, holderHashes);
          }
          continue;
        }
        const [winner, ...rest] = edits;
        const bases = edits.map((v) => state.manifest[v.file]);
        if (rel === spec.index && rest.length) {
          const names = new Set(namesIn(at(clone, keyDir(spec.id, key))));
          const merged = rest.reduce((acc, v) => mergeIndex(acc, dataOf(v.file).toString("utf8"), names), dataOf(winner!.file).toString("utf8"));
          await setClone(Buffer.from(merged), winner!.mtime, bases, holderHashes);
        } else if (rest.length) {
          let acc = dataOf(winner!.file);
          let mergedAny = false;
          const winnerBase = state.manifest[winner!.file];
          const baseBuf = winnerBase && history?.readVersion ? await history.readVersion(cloneRel, winnerBase) : null;
          const baseText = baseBuf !== null && isText(baseBuf) ? baseBuf.toString("utf8") : null;
          const filed = new Set([winner!.hash]);
          for (const v of rest) {
            if (filed.has(v.hash)) continue;
            filed.add(v.hash);
            const data = dataOf(v.file);
            const sharedBase = baseText !== null && state.manifest[v.file] === winnerBase ? baseText : null;
            if (sharedBase !== null && isText(acc) && isText(data)) {
              const m = await merge3(sharedBase, acc.toString("utf8"), data.toString("utf8"));
              if (m.ok) {
                acc = Buffer.from(m.text);
                mergedAny = true;
                continue;
              }
            }
            if (spec.conflicts === "resolver" && collide && isText(acc) && isText(data)) {
              const prevText = acc.toString("utf8");
              const kept = await resolve({
                store: spec.id, key, file: rel, ...(sharedBase !== null ? { base: sharedBase } : {}),
                native: prevText, nativeTime: winner!.mtime, clone: data.toString("utf8"),
                theirsDevice: device, theirsTime: v.mtime,
              });
              if (kept !== null) {
                if (kept !== prevText) mergedAny = true;
                acc = Buffer.from(kept);
                continue;
              }
            }
            fileConflict(spec.id, key, rel, data);
          }
          await setClone(acc, mergedAny ? now.getTime() : winner!.mtime, [winnerBase], holderHashes);
        } else {
          await setClone(dataOf(winner!.file), winner!.mtime, [state.manifest[winner!.file]], holderHashes);
        }
        for (const v of edits) state.manifest[v.file] = v.hash;
      }
    }
    for (const f of Object.values(state.folders)) {
      if (f.store !== spec.id || f.formerKey === undefined) continue;
      if (f.status === "mapped" && f.key !== null && f.key !== f.formerKey) {
        rmSync(retiredFile(clone, spec.id, f.key), { force: true });
        if (!mapped.has(f.formerKey)) writeAtomic(retiredFile(clone, spec.id, f.formerKey), Buffer.from(`${f.key}\n`));
      }
      delete f.formerKey;
    }
  }
  return { changed, conflicts, linked: [...links], ...(deleted.length ? { deleted } : {}), ...(emptied.length ? { emptied } : {}), ...(held.length ? { held } : {}) };
}

export interface KeyMismatch {
  key: string;
  folder: string;
  other: string;
}

export async function copyOut(
  clone: string, changed: string[], specs: StoreSpec[], state: MemoryState, env: Env,
  locate: (store: string, key: string) => Promise<string | string[] | null>,
  retryHeld: (key: string) => boolean = () => true,
  files?: FileHooks,
): Promise<{
  written: string[]; skipped: string[]; held: string[]; failed: { file: string; error: string }[]; mismatched: KeyMismatch[]; linked: string[];
}> {
  const written: string[] = [];
  const skipped: string[] = [];
  const held: string[] = [];
  const failed: { file: string; error: string }[] = [];
  const mismatched: KeyMismatch[] = [];
  const links = new Set<string>();
  for (const spec of specs) {
    if (!spec.enabled) continue;
    const storeDir = join(clone, spec.id);
    const mapped = mappedByKey(state, spec);
    const heldKeys = state.held.filter((h) => h.startsWith(`${spec.id}/`)).map((h) => h.slice(spec.id.length + 1));
    const known = new Set([...mapped.keys(), ...heldKeys]);
    const ownFiles = (key: string) =>
      filesUnder(at(clone, keyDir(spec.id, key)), (r) => links.add(at(clone, clonePath(spec.id, key, r)))).filter((p) => !skip(spec, p));
    const mismatch = (m: KeyMismatch) => {
      if (!mismatched.some((x) => x.folder === m.folder && x.key === m.key)) mismatched.push(m);
    };
    for (const [key, folders] of mapped) {
      const next = successorOf(clone, spec.id, key);
      if (next !== null) for (const f of folders) mismatch({ key: next, folder: f.folder, other: key });
    }

    const todo = new Map<string, Set<string>>();
    const add = (key: string, rel: string) => todo.set(key, (todo.get(key) ?? new Set()).add(rel));
    for (const path of changed) {
      const found = splitClonePath(path);
      if (found?.store === spec.id && isKeyOf(spec, found.key)) add(found.key, found.rel);
    }
    // File stores reconcile every clone slot and manifest entry directly so skipped/unchecked passes never wedge convergence.
    if (spec.kind === "files") {
      for (const path of filesUnder(storeDir, (r) => links.add(at(storeDir, r)))) {
        const found = splitClonePath(`${spec.id}/${path}`);
        if (found && isKeyOf(spec, found.key)) add(found.key, found.rel);
      }
      for (const [key, folders] of mapped) {
        for (const f of folders) {
          for (const n of f.names ?? []) if (state.manifest[at(f.folder, n)] !== undefined) add(key, n);
        }
      }
    }
    for (const key of heldKeys) if (!todo.has(key) && retryHeld(key)) todo.set(key, new Set());
    for (const [key, folders] of mapped) {
      if (!todo.has(key) && folders.some((f) => f.rekeyed || !hasManifest(state, spec, f))) todo.set(key, new Set());
    }

    for (const [key, rels] of todo) {
      const heldId = `${spec.id}/${key}`;
      const hold = () => {
        if (!state.held.includes(heldId)) state.held.push(heldId);
      };
      let folders = mapped.get(key) ?? [];
      const whole = !known.has(key) || heldKeys.includes(key);
      if (folders.length === 0 && successorOf(clone, spec.id, key) !== null) {
        state.held = state.held.filter((h) => h !== heldId);
        continue;
      }
      const addedFolders = new Set<string>();
      if (folders.length === 0 || (spec.kind === "files" && usesCheckouts(spec))) {
        const foundRoot = await locate(spec.id, key);
        const roots = foundRoot === null ? [] : Array.isArray(foundRoot) ? foundRoot : [foundRoot];
        if (folders.length === 0 && roots.length === 0) {
          hold();
          held.push(heldId);
          continue;
        }
        for (const root of roots) {
          const target = normalize(spec.kind === "files" ? root : await folderFor(spec, root, env));
          if (folders.some((f) => samePath(f.folder, target))) continue;
          const prior = Object.values(state.folders).find((f) => f.store === spec.id && samePath(f.folder, target));
          if (prior?.status === "mapped" && prior.key !== null && prior.key !== key) {
            hold();
            mismatch({ key, folder: prior.folder, other: prior.key });
            continue;
          }
          const folder = prior?.folder ?? target;
          mkdirSync(folder, { recursive: true });
          const entry: FolderEntry = { store: spec.id, folder, key, status: "mapped", firstSeen: new Date().toISOString(), project: root };
          state.folders[`${spec.id}:${folder}`] = entry;
          folders = [...folders, entry];
          addedFolders.add(folder);
        }
        if (folders.length === 0) continue;
        mapped.set(key, folders);
        known.add(key);
      }
      if (whole) state.held = state.held.filter((h) => h !== heldId);
      const fresh = new Set([...addedFolders, ...folders.filter((f) => whole || f.rekeyed || !hasManifest(state, spec, f)).map((f) => f.folder)]);
      const all = new Set(rels);
      if (fresh.size > 0) for (const p of ownFiles(key)) all.add(p);
      const writable = new Map<string, Set<string>>();
      if (spec.kind === "files") for (const f of folders) writable.set(f.folder, (await files?.writable(f, [...all])) ?? new Set());
      const unwritten = new Set<string>();
      for (const rel of [...all].sort()) {
        if (skip(spec, rel)) continue;
        const cloneFile = at(clone, clonePath(spec.id, key, rel));
        if (linked(clone, clonePath(spec.id, key, rel))) {
          links.add(cloneFile);
          continue;
        }
        const cloneHash = sha(cloneFile);
        for (const entry of folders) {
          const { folder } = entry;
          if (!rels.has(rel) && !fresh.has(folder)) continue;
          if (spec.kind === "files" && !writable.get(folder)?.has(rel)) continue;
          const file = at(folder, rel);
          if (linked(folder, rel)) {
            links.add(file);
            continue;
          }
          const hash = sha(file);
          const base = state.manifest[file];
          if (hash === cloneHash) {
            if (hash === null) delete state.manifest[file];
            else state.manifest[file] = hash;
          } else if (hash !== (base ?? null)) {
            skipped.push(file);
          } else {
            try {
              if (cloneHash === null) {
                if (!removeAtomic(file, hash)) {
                  skipped.push(file);
                  continue;
                }
              } else {
                if (hash === null) await files?.beforeCreate(entry, rel);
                if (!writeAtomic(file, readFileSync(cloneFile), hash)) {
                  skipped.push(file);
                  continue;
                }
              }
            } catch (e) {
              failed.push({ file, error: e instanceof Error ? e.message : String(e) });
              unwritten.add(folder);
              continue;
            }
            if (cloneHash === null) delete state.manifest[file];
            else state.manifest[file] = cloneHash;
            written.push(file);
          }
        }
      }
      for (const f of folders) if (f.rekeyed && !unwritten.has(f.folder)) delete f.rekeyed;
    }
  }
  return { written, skipped, held, failed, mismatched, linked: [...links] };
}
