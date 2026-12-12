import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "./device.js";
import { storeBlock } from "./fsedit.js";
import { NAME } from "./name.js";
import type { NeedsYou } from "./output.js";

export interface State {
  file: string;
  links: Record<string, string>;
  keys: Record<string, string>;
  hashes: Record<string, string>;
}

export const stateFile = () => join(configDir(), "owned.json");

// A step that waited out the sync lock without recording what it set up.
export const stateBusy = (what: string): NeedsYou => ({
  reason_code: "sync_busy", action: `Another ${NAME} run held the lock, so ${NAME} did not record ${what}; run the command again.`,
});

export function loadState(file = stateFile()): State {
  let raw: Partial<State> = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { file, links: raw.links ?? {}, keys: raw.keys ?? {}, hashes: raw.hashes ?? {} };
}

// Returns the block instead of writing when the store is tracked: device data never lands in git.
export function saveState(state: State): NeedsYou | null {
  const blocked = storeBlock(state.file);
  if (blocked) return blocked;
  const { file, ...data } = state;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, ...data }, null, 2) + "\n");
    renameSync(tmp, file);
  } catch (e) {
    // An interrupted save must not leave a second copy of the ownership state behind.
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the write never created it, or it is not ours to remove
    }
    throw e;
  }
  return null;
}

// Checkouts a session-hook sync ran in on this device, as identity → path.
export function seenCheckouts(state: State): [string, string][] {
  return Object.entries(state.keys).flatMap(([k, v]) => {
    if (!k.startsWith("seen:")) return [];
    try {
      const path = (JSON.parse(v) as { path?: unknown } | null)?.path;
      return typeof path === "string" ? [[k.slice("seen:".length), path] as [string, string]] : [];
    } catch {
      return [];
    }
  });
}
