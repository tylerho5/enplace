import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { splitClonePath } from "./layout.js";

// Every deletion that reaches the sync repo leaves a record in .deleted/, one file per deletion so two devices never edit
// the same file. The record names the git blob of the last version, which the repo's history keeps, so a deletion can be undone.

export const DELETED = ".deleted";

export interface Deletion {
  // Clone path of the deleted file, as <store>/<encoded key>/<path>.
  path: string;
  device: string;
  time: string;
  blob: string;
}

export interface DeletionRecord extends Deletion {
  // Clone path of the record itself.
  record: string;
}

const at = (base: string, rel: string) => join(base, ...rel.split("/"));
const stamp = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export const blobId = (data: Buffer): string => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

// The path as a person reads it, with the key written plainly: claude/github.com/o/r/fact.md.
export function displayPath(path: string): string {
  const parts = splitClonePath(path);
  return parts ? `${parts.store}/${parts.key}/${parts.rel}` : path;
}

export function recordDeletion(clone: string, path: string, data: Buffer, device: string, now: Date): string {
  const who = device.replace(/[^A-Za-z0-9_-]/g, "-") || "unknown";
  const tag = createHash("sha256").update(path).digest("hex").slice(0, 8);
  const stem = `${DELETED}/${stamp(now)}.${who}.${tag}`;
  let rel = `${stem}.json`;
  for (let n = 2; existsSync(at(clone, rel)); n++) rel = `${stem}.${n}.json`;
  const record: Deletion = { path, device, time: now.toISOString(), blob: blobId(data) };
  mkdirSync(at(clone, DELETED), { recursive: true });
  writeFileSync(at(clone, rel), `${JSON.stringify(record, null, 2)}\n`);
  return rel;
}

export function readDeletion(clone: string, record: string): DeletionRecord | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(at(clone, record), "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const { path, device, time, blob } = raw as Record<string, unknown>;
    if (typeof path !== "string" || typeof device !== "string" || typeof time !== "string" || typeof blob !== "string") return null;
    if (!/^[0-9a-f]{40}$/.test(blob) || path.split("/").some((p) => p === "" || p === "." || p === "..")) return null;
    return { path, device, time, blob, record };
  } catch {
    return null;
  }
}

// Newest first.
export function listDeletions(clone: string): DeletionRecord[] {
  let names: string[];
  try {
    names = readdirSync(at(clone, DELETED)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((n) => readDeletion(clone, `${DELETED}/${n}`))
    .filter((r): r is DeletionRecord => r !== null)
    .sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : a.record < b.record ? 1 : -1));
}
