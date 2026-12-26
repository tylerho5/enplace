import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "../device.js";
import { replaceFileSync, storeBlock } from "../fsedit.js";
import type { NeedsYou } from "../output.js";

export interface FolderEntry {
  store: string;
  folder: string;
  key: string | null;
  status: "mapped" | "pending" | "excluded" | "gone";
  firstSeen: string;
  lastChecked?: string;
  project?: string;
  rekeyed?: boolean;
  formerKey?: string;
  // file stores only: the clone names this placement syncs, rewritten by every discovery
  names?: string[];
}

export interface MemoryState {
  file: string;
  folders: Record<string, FolderEntry>;
  manifest: Record<string, string>;
  // Synced folder -> its identity (inode and creation time) when last synced, so a replaced folder is not read as deletions.
  anchors: Record<string, string>;
  held: string[];
  lastSync: { push?: string; pull?: string; byStore: Record<string, string> };
  mirroredHead?: string;
  mirrorRetry?: { at: string; delayMs: number };
  usingMirror?: { since: string };
  mirrorFetchedAt?: string;
  mirrorDiverged?: { at: string; reason: string };
  copiedHead: Record<string, string>;
  copyOutFailures: Record<string, Record<string, number>>;
  // Clone paths that copyOut skipped or failed on, retried on the next pass even if HEAD did not move.
  pendingCopyOut?: Record<string, string[]>;
}

export const memoryStateFile = () => join(configDir(), "memory.json");

export function loadMemoryState(file = memoryStateFile()): MemoryState {
  let raw: Partial<MemoryState> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) raw = parsed as Partial<MemoryState>;
  } catch {
    raw = {};
  }
  return {
    file,
    folders: raw.folders ?? {},
    manifest: raw.manifest ?? {},
    anchors: raw.anchors ?? {},
    held: raw.held ?? [],
    lastSync: { ...raw.lastSync, byStore: raw.lastSync?.byStore ?? {} },
    ...(raw.mirroredHead !== undefined ? { mirroredHead: raw.mirroredHead } : {}),
    ...(raw.mirrorRetry !== undefined ? { mirrorRetry: raw.mirrorRetry } : {}),
    ...(raw.usingMirror !== undefined ? { usingMirror: raw.usingMirror } : {}),
    ...(raw.mirrorFetchedAt !== undefined ? { mirrorFetchedAt: raw.mirrorFetchedAt } : {}),
    ...(raw.mirrorDiverged !== undefined ? { mirrorDiverged: raw.mirrorDiverged } : {}),
    copyOutFailures: raw.copyOutFailures ?? {},
    copiedHead: raw.copiedHead ?? {},
    ...(raw.pendingCopyOut !== undefined ? { pendingCopyOut: raw.pendingCopyOut } : {}),
  };
}

export function saveMemoryState(state: MemoryState): NeedsYou | null {
  const blocked = storeBlock(state.file);
  if (blocked) return blocked;
  const { file, ...data } = state;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, ...data }, null, 2) + "\n");
    replaceFileSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the write never created it
    }
    throw e;
  }
  return null;
}
