import { existsSync } from "node:fs";
import type { Env } from "../agents/registry.js";
import { needs, note, result } from "../commands/common.js";
import { NAME } from "../name.js";
import type { Effect, NeedsYou, Result } from "../output.js";
import type { SyncDeps } from "../sync.js";
import { listConflictPaths } from "./conflicts.js";
import { recentDeletions, type DeletedEntry } from "./deleted-cli.js";
import { centralUrl, mirrorDivergedAction } from "./central.js";
import { unresolvedNeedsYou } from "./discover.js";
import { isReady, memoryReady } from "./ready.js";
import { expandPath } from "./spec.js";
import { loadMemoryState, type MemoryState } from "./state.js";

const RECENT_DELETION_DAYS = 7;

export interface StoreStatus {
  id: string;
  enabled: boolean;
  folders: number;
  skipped: string | null;
}

export interface MemoryStatus extends Result {
  lastSync: MemoryState["lastSync"];
  stores: StoreStatus[];
  pending: { store: string; folder: string }[];
  held: string[];
  conflicts: string[];
  deleted: DeletedEntry[];
}

export async function memoryStatus(deps: SyncDeps = {}): Promise<MemoryStatus | Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { cfg, repo } = ready;
  const env: Env = deps.env ?? process.env;
  const now = (deps.clock ?? (() => new Date()))();
  const state = loadMemoryState();

  const stores: StoreStatus[] = cfg.stores.map((s) => {
    let skipped: string | null = null;
    if (s.enabled && s.kind === "folders") {
      const root = expandPath(s.root, {}, env);
      if (!existsSync(root)) skipped = `store root ${root} does not exist`;
    }
    const folders = Object.values(state.folders).filter((f) => f.store === s.id && f.status === "mapped").length;
    return { id: s.id, enabled: s.enabled, folders, skipped };
  });
  for (const e of cfg.storeErrors) stores.push({ id: e.id, enabled: false, folders: 0, skipped: e.error });

  const unresolved = unresolvedNeedsYou(state, now);
  const pending = unresolved.map((n) => ({ store: n.agent!, folder: n.scope! }));
  const conflicts = listConflictPaths(repo);
  const deleted = recentDeletions(repo, now, RECENT_DELETION_DAYS).filter((d) => !d.present);

  const needsYou: NeedsYou[] = [...unresolved];
  if (conflicts.length) {
    needsYou.push(needs("memory_conflict_copies", `${conflicts.length} conflict cop${conflicts.length === 1 ? "y" : "ies"}; run ${NAME} memory conflicts list, then ${NAME} memory conflicts resolve <path> --keep live|copy|--from <file> for each`));
  }

  if (state.mirrorDiverged && cfg.mirror && cfg.mirrorFallback && cfg.central.kind === "device") {
    needsYou.push(needs("memory_mirror_diverged", mirrorDivergedAction(cfg.mirror, centralUrl(cfg, cfg.central.device, env), state.mirrorDiverged.reason)));
  }

  const effect: Effect[] = stores.map((s) => ({
    item: s.id, agent: s.id, scope: "memory store", layer: "memory", before: "-", state: "unchanged",
    after: s.skipped ? `skipped (${s.skipped})` : `${s.enabled ? "enabled" : "disabled"}, ${s.folders} folder${s.folders === 1 ? "" : "s"} mapped`,
  }));
  const last = state.lastSync;
  const unchanged = [
    note("memory_last_sync", last.push || last.pull ? `Last sync: pull ${last.pull ?? "never"}, push ${last.push ?? "never"}` : "Memory has not synced yet"),
    ...(state.usingMirror && cfg.central.kind === "device"
      ? [note("memory_using_mirror", `Syncing through the mirror since ${state.usingMirror.since}; the hub ${cfg.central.device} did not answer on the last sync`)]
      : []),
    ...(deleted.length
      ? [note("memory_recent_deletions", `${deleted.length} file${deleted.length === 1 ? " was" : "s were"} deleted on every device in the last ${RECENT_DELETION_DAYS} days, the latest ${deleted[0]!.display} on ${deleted[0]!.device}; run ${NAME} memory deleted to list them and ${NAME} memory restore <path> to bring one back`, deleted.map((d) => d.display))]
      : []),
    ...(state.held.length ? [note("memory_held", `Memory for projects not on this device stays in the clone: ${state.held.join(", ")}`, state.held)] : []),
  ];

  return {
    ...result("no_change", {
      effect, unchanged, needsYou, changedText: "Nothing.",
      effectNote: "No stores are configured.",
      next: needsYou.length ? [`Fix the items under Needs you, then run ${NAME} memory sync.`] : [],
    }),
    lastSync: last, stores, pending, held: state.held, conflicts, deleted,
  };
}
