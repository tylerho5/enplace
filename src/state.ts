import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "./device.js";
import { replaceFileSync, storeBlock } from "./fsedit.js";
import { NAME } from "./name.js";
import type { NeedsYou } from "./output.js";

export interface State {
  file: string;
  links: Record<string, string>;
  keys: Record<string, string>;
  hashes: Record<string, string>;
}

const saved = new WeakMap<State, { file: string; text: string; stamp: string }>();

const formatStamp = (s: { dev: bigint; ino: bigint; ctimeNs: bigint; mtimeNs: bigint; size: bigint }) =>
  `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`;

function fileStamp(file: string): string | null {
  try {
    return formatStamp(statSync(file, { bigint: true }));
  } catch {
    return null;
  }
}

export const stateFile = () => join(configDir(), "owned.json");

// The lock wait ran out before the step's callback ran, so nothing was changed.
export const stateBusy = (what: string): NeedsYou => ({
  reason_code: "sync_busy", action: `Another ${NAME} run held the lock, so ${NAME} did not ${what}; run the command again.`,
});

export function loadState(file = stateFile()): State {
  let rawText: string | null = null;
  let stamp: string | null = null;
  let raw: Partial<State> = {};
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    stamp = formatStamp(fstatSync(fd, { bigint: true }));
    rawText = readFileSync(fd, "utf8");
    raw = JSON.parse(rawText) as Partial<State>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const state: State = { file, links: raw.links ?? {}, keys: raw.keys ?? {}, hashes: raw.hashes ?? {} };
  if (rawText !== null && stamp !== null) saved.set(state, { file, text: rawText, stamp });
  return state;
}

// Returns the block instead of writing when the store is tracked: device data never lands in git.
export function saveState(state: State): NeedsYou | null {
  const blocked = storeBlock(state.file);
  if (blocked) return blocked;
  const { file, ...data } = state;
  const text = JSON.stringify({ version: 1, ...data }, null, 2) + "\n";
  const prev = saved.get(state);
  if (prev && prev.file === file && prev.text === text && fileStamp(file) === prev.stamp) return null;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    replaceFileSync(tmp, file);
  } catch (e) {
    // An interrupted save must not leave a second copy of the ownership state behind.
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the write never created it, or it is not ours to remove
    }
    throw e;
  }
  const stamp = fileStamp(file);
  if (stamp !== null) saved.set(state, { file, text, stamp });
  else saved.delete(state);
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
