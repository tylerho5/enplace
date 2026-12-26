import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileSync } from "../fsedit.js";
import type { StoreSpec } from "./spec.js";
import type { MemoryState } from "./state.js";

// The sync repo holds every store as <store>/<key>/<path>. A key (github.com/o/r, home/code/x, claude, ~) is one path segment,
// with "/" written as %2F, so a repo path splits into store, key and path with no guessing, and a path keeps its folders.

export const encodeKey = (key: string): string => key.replace(/%/g, "%25").replace(/\//g, "%2F");
export const decodeKey = (segment: string): string => segment.replace(/%(2F|25)/gi, (m) => (m.toUpperCase() === "%2F" ? "/" : "%"));

export const clonePath = (store: string, key: string, rel: string): string => `${store}/${encodeKey(key)}/${rel}`;
export const keyDir = (store: string, key: string): string => `${store}/${encodeKey(key)}`;

export function splitClonePath(path: string): { store: string; key: string; rel: string } | null {
  const parts = path.split("/");
  if (parts.length < 3 || parts.some((p) => p === "")) return null;
  return { store: parts[0]!, key: decodeKey(parts[1]!), rel: parts.slice(2).join("/") };
}

const at = (base: string, rel: string) => join(base, ...rel.split("/"));

function filesUnder(dir: string, prefix = ""): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.isDirectory()) return filesUnder(join(dir, e.name), `${prefix}${e.name}/`);
    return e.isFile() ? [`${prefix}${e.name}`] : [];
  });
}

// A store whose keys are single words (an agent id, or "~") was never nested, so a plain folder name is already a key.
const singleWordKeys = (spec: StoreSpec) => spec.kind === "files" && spec.placement.from !== "checkouts";

// The one bare key projectKey returns is "home" (the home folder itself); every other project key has a "/" (github.com/o/r, home/code/x).
export const isProjectKey = (key: string): boolean => key === "home" || key.includes("/");

// Whether a key can belong to a store.
export const isKeyOf = (spec: StoreSpec, key: string): boolean => singleWordKeys(spec) || isProjectKey(key);

// How the layout before one-segment keys split <key...>/<file>: a file store's last segment was the whole name, with
// folders written as %2F; a folder store's key was the longest known key, or a folder holding the store's index.
function legacySplit(spec: StoreSpec, parts: string[], known: Set<string>, hasIndex: (key: string) => boolean): { key: string; rel: string } {
  if (spec.kind === "files") return { key: parts.slice(0, -1).join("/"), rel: decodeKey(parts[parts.length - 1]!) };
  for (let n = parts.length - 1; n >= 1; n--) {
    const key = parts.slice(0, n).join("/");
    if (known.has(key) || hasIndex(key)) return { key, rel: parts.slice(n).join("/") };
  }
  return { key: parts.slice(0, -1).join("/"), rel: parts[parts.length - 1]! };
}

function move(clone: string, from: string, to: string): boolean {
  if (from === to) return false;
  const src = at(clone, from);
  const dst = at(clone, to);
  if (existsSync(dst)) {
    // Both layouts held the file; the one already in place wins and the stray copy goes.
    rmSync(src, { force: true });
  } else {
    mkdirSync(dirname(dst), { recursive: true });
    replaceFileSync(src, dst);
  }
  let dir = dirname(src);
  while (dir.startsWith(clone) && dir !== clone) {
    try {
      if (readdirSync(dir).length) break;
      rmSync(dir, { recursive: true });
    } catch {
      break;
    }
    dir = dirname(dir);
  }
  return true;
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// Moves files still in the older layout (written before this version, or later by a device that has not updated) into
// the one-segment key layout: live files, conflict copies and retired-key records. Returns how many files moved.
export function normalizeLayout(clone: string, specs: readonly StoreSpec[], state: MemoryState): number {
  let moved = 0;
  for (const spec of specs) {
    const known = new Set<string>([
      ...Object.values(state.folders).filter((f) => f.store === spec.id && f.key !== null).map((f) => f.key!),
      ...state.held.filter((h) => h.startsWith(`${spec.id}/`)).map((h) => h.slice(spec.id.length + 1)),
    ]);
    const index = spec.index;
    // A bare "home" stays here: in the older layout it was the first folder of home/<path> keys, and legacySplit finds which.
    const legacyKey = (segment: string) => !singleWordKeys(spec) && !decodeKey(segment).includes("/");

    for (const base of [spec.id, `.conflicts/${spec.id}`]) {
      const root = at(clone, base);
      if (!isDir(root)) continue;
      const hasIndex = (key: string) => index !== undefined && existsSync(at(root, `${key}/${index}`));
      // Every target is worked out before any file moves, since a key is found by its index file still being in place.
      const moves: [string, string][] = [];
      for (const top of readdirSync(root)) {
        if (!isDir(join(root, top))) continue;
        for (const file of filesUnder(join(root, top))) {
          const parts = [top, ...file.split("/")];
          if (legacyKey(top)) {
            const { key, rel } = legacySplit(spec, parts, known, hasIndex);
            moves.push([`${base}/${parts.join("/")}`, `${base}/${encodeKey(key)}/${rel}`]);
          } else if (spec.kind === "files" && parts.length === 2 && /%2F/i.test(parts[1]!)) {
            moves.push([`${base}/${parts.join("/")}`, `${base}/${top}/${decodeKey(parts[1]!)}`]);
          }
        }
      }
      for (const [from, to] of moves) if (move(clone, from, to)) moved++;
    }

    const retired = at(clone, `.retired/${spec.id}`);
    if (!isDir(retired)) continue;
    for (const file of filesUnder(retired)) {
      if (!file.includes("/") || !file.endsWith(".key")) continue;
      const key = file.slice(0, -".key".length);
      if (move(clone, `.retired/${spec.id}/${file}`, `.retired/${spec.id}/${encodeKey(key)}.key`)) moved++;
    }
  }
  return moved;
}
