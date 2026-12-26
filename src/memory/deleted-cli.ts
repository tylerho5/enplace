import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { note, quoteArg, refused, result } from "../commands/common.js";
import { replaceFileSync } from "../fsedit.js";
import { runGit } from "../git.js";
import { NAME } from "../name.js";
import { skippedResult, type Change, type Effect, type Result } from "../output.js";
import { lockHolderPid, withLock } from "../repo.js";
import { DELETED, displayPath, listDeletions, type DeletionRecord } from "./deleted.js";
import { isReady, memoryReady } from "./ready.js";
import { identify, memorySync, readGitBlob, type MemorySyncDeps } from "./sync.js";

const at = (base: string, rel: string) => join(base, ...rel.split("/"));
const DAY_MS = 24 * 60 * 60_000;
export const RECENT_DAYS = 30;

export interface DeletedEntry {
  path: string;
  display: string;
  device: string;
  time: string;
  present: boolean;
}

// The newest record of each path, newest first.
function latest(records: DeletionRecord[]): DeletionRecord[] {
  const seen = new Set<string>();
  return records.filter((r) => !seen.has(r.path) && seen.add(r.path));
}

export function recentDeletions(clone: string, now: Date, days = RECENT_DAYS): DeletedEntry[] {
  const since = now.getTime() - days * DAY_MS;
  return latest(listDeletions(clone))
    .filter((r) => Date.parse(r.time) >= since)
    .map((r) => ({ path: r.path, display: displayPath(r.path), device: r.device, time: r.time, present: existsSync(at(clone, r.path)) }));
}

export async function memoryDeleted(opts: { all?: boolean }, deps: MemorySyncDeps = {}): Promise<Result & { deleted?: DeletedEntry[] }> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const now = (deps.now ?? deps.clock ?? (() => new Date()))();
  const deleted = recentDeletions(ready.repo, now, opts.all ? Infinity : RECENT_DAYS);
  const effect: Effect[] = deleted.map((d) => ({
    item: d.display, agent: d.path.split("/")[0]!, scope: d.device, layer: "memory",
    before: `deleted ${d.time}`, after: d.present ? "back in the repo" : "deleted", state: "unchanged",
  }));
  const first = deleted.find((d) => !d.present);
  return {
    ...result("no_change", {
      effect, changedText: "Nothing.", effectNote: opts.all ? "No deletions are recorded." : `No deletions in the last ${RECENT_DAYS} days.`,
      unchanged: [note("memory_deletions_listed", `${deleted.length} deleted file${deleted.length === 1 ? "" : "s"}${opts.all ? "" : ` in the last ${RECENT_DAYS} days`}`)],
      next: first ? [`Run ${NAME} memory restore ${quoteArg(first.display)} to bring a file back on every device`] : [],
    }),
    deleted,
  };
}

function writeAtomic(file: string, data: Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.enplace-${process.pid}.tmp`);
  try {
    writeFileSync(tmp, data);
    replaceFileSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// A target names a deleted file or a folder holding deleted files, written as `memory deleted` shows it or as the repo stores it.
function matches(r: DeletionRecord, target: string): boolean {
  const shown = displayPath(r.path);
  return [r.path, shown].some((p) => p === target || p.startsWith(`${target}/`));
}

export async function memoryRestore(target: string, opts: { dryRun?: boolean }, deps: MemorySyncDeps = {}): Promise<Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { repo: clone, device } = ready;
  const want = target.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const notFound = () => refused("deletion_not_found", {
    unchanged: `Nothing was restored. No recorded deletion matches ${target}`,
    needs: "Name a file or folder that memory deleted lists", next: `Run ${NAME} memory deleted --all`,
  });
  if (!want) return notFound();
  const all = listDeletions(clone);
  const picked = latest(all.filter((r) => matches(r, want)));
  if (picked.length === 0) return notFound();
  const missing = picked.filter((r) => !existsSync(at(clone, r.path)));
  const eff: Effect[] = picked.map((r) => ({
    item: displayPath(r.path), agent: r.path.split("/")[0]!, scope: r.device, layer: "memory",
    before: existsSync(at(clone, r.path)) ? "present" : "deleted", after: "present", state: opts.dryRun ? "planned" : "applied",
  }));
  if (missing.length === 0) {
    return result("no_change", {
      changedText: "Nothing.", effect: eff.map((e) => ({ ...e, state: "unchanged" })),
      unchanged: [note("already_present", `${picked.map((r) => displayPath(r.path)).join(", ")} ${picked.length === 1 ? "is" : "are"} already back in the sync repo`)],
    });
  }
  if (opts.dryRun) {
    return result("planned", {
      plannedExit: 0, changedText: "Nothing. This is a dry run.", effect: eff,
      unchanged: [note("dry_run", `${clone}. --dry-run writes nothing`)], next: ["Run the same command without --dry-run."],
    });
  }

  const locked = await withLock(async () => {
    await identify(clone, device.device);
    const restored: string[] = [];
    const lost: string[] = [];
    for (const r of missing) {
      if (existsSync(at(clone, r.path))) continue;
      const data = await readGitBlob(clone, r.blob);
      if (data === null) {
        lost.push(displayPath(r.path));
        continue;
      }
      writeAtomic(at(clone, r.path), data);
      restored.push(r.path);
    }
    // A restored file's records go, so it no longer lists as deleted.
    const done = new Set(restored);
    for (const r of all) if (done.has(r.path)) rmSync(at(clone, r.record), { force: true });
    if (restored.length) {
      const add = await runGit(clone, ["add", "-A", "--", DELETED, ...restored]);
      if (add.status !== 0) throw new Error(add.stderr.trim() || "git add failed");
      const commit = await runGit(clone, ["commit", "-q", "--no-verify", "-m", `${NAME}: restore ${restored.map(displayPath).join(", ")}`], { configIdentity: true });
      if (commit.status !== 0) throw new Error(commit.stderr.trim() || "git commit failed");
    }
    return { restored, lost };
  }, { name: "memory.lock" });
  if (locked === "busy") return skippedResult("memory_sync_busy", "memory restore", lockHolderPid({ name: "memory.lock" }));
  if (locked.restored.length === 0) {
    return refused("deletion_history_missing", {
      unchanged: `Nothing was restored. The sync repo's history no longer holds ${locked.lost.join(", ")}`,
      needs: "Recover the file from a device or backup that still has it", next: `Run ${NAME} memory deleted`,
    });
  }

  const synced = await memorySync(deps);
  const changed: Change[] = [
    ...locked.restored.map((p): Change => ({ operation: "write", item: p, summary: `Restored ${displayPath(p)} on every device` })),
    ...synced.changed,
  ];
  const unchanged = [
    ...(locked.lost.length ? [note("deletion_history_missing", `The sync repo's history no longer holds ${locked.lost.join(", ")}, so ${locked.lost.length === 1 ? "it was" : "they were"} not restored`)] : []),
    ...synced.unchanged,
  ];
  return result("applied", { changed, effect: [...eff, ...synced.effect], unchanged, needsYou: synced.needsYou, next: synced.next });
}
