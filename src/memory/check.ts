import { existsSync, readFileSync } from "node:fs";
import { dirname, normalize } from "node:path";
import type { Env } from "../agents/registry.js";
import { needs, note, refused, result } from "../commands/common.js";
import { NAME } from "../name.js";
import type { Effect, NeedsYou, Result } from "../output.js";
import { checkoutAt, discoverCheckouts } from "../device.js";
import { loadState, seenCheckouts } from "../state.js";
import { readDevice, type SyncDeps } from "../sync.js";
import { parseMemoryConfig, type MemoryConfig } from "./config.js";
import { checkFileStore, registeredInstructions, usesCheckouts, type CheckedPlacement } from "./files.js";
import { projectKey, projectRoot, samePath } from "./keys.js";
import type { FileStoreSpec } from "./spec.js";
import { isReady, memoryReady } from "./ready.js";
import { folderFor, listFolders, projectOf } from "./strategies.js";

export interface CheckedFolder {
  folder: string;
  project: string | null;
  key: string | null;
  roundTrip: boolean;
}

const norm = (p: string) => normalize(p).replace(/\\/g, "/").replace(/\/+$/, "");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Checked = Result & { folders?: CheckedFolder[] | CheckedPlacement[] };

async function checkFiles(spec: FileStoreSpec, cfg: MemoryConfig, env: Env): Promise<Checked> {
  const loaded = readDevice();
  const device = "device" in loaded ? loaded.device : null;
  const checkouts = usesCheckouts(spec) && device ? [...(await discoverCheckouts(device).catch(() => []))] : [];
  if (usesCheckouts(spec)) {
    let seen: string[] = [];
    try {
      seen = seenCheckouts(loadState()).map(([, p]) => p).filter((p) => existsSync(p));
    } catch {
      seen = [];
    }
    for (const p of seen) {
      if (checkouts.some((c) => samePath(c.path, p) || c.worktrees.some((w) => samePath(w, p)))) continue;
      const co = await checkoutAt(p).catch(() => null);
      if (co && !checkouts.some((c) => samePath(c.path, co.path))) checkouts.push(co);
    }
  }
  const effectiveCfg: MemoryConfig = { ...cfg, instructions: registeredInstructions(cfg.instructions, device?.repo ?? "") };
  const folders = await checkFileStore(spec, effectiveCfg, env, checkouts);
  const list = (names: string[]) => names.join(", ") || "nothing";
  const effect: Effect[] = folders.map((p) => ({
    item: p.folder, agent: spec.id, scope: "memory folder", layer: "memory", before: "-", state: "unchanged",
    after: p.key === null ? "excluded" : p.unchecked ? `${p.key}, tracked check failed` : `${p.key}, syncs ${list(p.syncs)}${p.tracked.length ? `; tracked ${list(p.tracked)}` : ""}`,
  }));
  const needsYou = [
    ...folders.filter((p) => p.unchecked).map((p) =>
      needs("memory_tracked_check_failed", `Could not check which files git tracks in ${p.folder}; fix the checkout`, { agent: spec.id, scope: p.folder })),
    ...folders.flatMap((p) => (p.held ?? []).map((h) =>
      needs("memory_file_held", `${h.file} in ${p.folder} would not sync because ${h.reason}`, { agent: spec.id, scope: p.folder }))),
  ];
  return {
    ...result("no_change", {
      effect, needsYou,
      effectNote: "No files found.",
      unchanged: [note("memory_check_readonly", "Nothing was written; this was a dry run")],
      next: [],
    }),
    folders,
  };
}

export async function checkStore(id: string, deps: SyncDeps = {}, configPath?: string): Promise<Checked> {
  let cfg: MemoryConfig;
  let repo: string;
  if (configPath) {
    try {
      cfg = parseMemoryConfig(readFileSync(configPath, "utf8"));
    } catch (e) {
      return refused("memory_store_unknown", { unchanged: `Memory folders. ${configPath} could not be read`, needs: `Fix ${configPath}: ${message(e)}`, next: `Edit ${configPath}, then run ${NAME} memory check-store ${id} --config ${configPath}` });
    }
    repo = dirname(configPath);
  } else {
    const ready = memoryReady();
    if (!isReady(ready)) return ready;
    ({ cfg, repo } = ready);
  }
  const bad = cfg.storeErrors.find((e) => e.id === id);
  const spec = cfg.stores.find((s) => s.id === id);
  if (bad || !spec) {
    const why = bad ? `its spec is invalid (${bad.error})` : `memory.toml has no store ${id}`;
    return refused("memory_store_unknown", { unchanged: `Memory folders. Store ${id} was not checked`, needs: `Fix ${id}: ${why}`, next: `Edit ${repo}/memory.toml, then run ${NAME} memory check-store ${id}` });
  }

  const env: Env = { ...(deps.env ?? process.env), ENPLACE_MEMORY_REPO: repo };
  if (spec.kind === "files") return checkFiles(spec, cfg, env);
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const roots = new Map<string, Promise<string>>();
  const rootOf = (p: string) => {
    let r = roots.get(p);
    if (!r) roots.set(p, (r = projectRoot(p)));
    return r;
  };

  const folders: CheckedFolder[] = [];
  const effect: Effect[] = [];
  const needsYou: NeedsYou[] = [];
  const row = (folder: string, after: string): Effect =>
    ({ item: folder, agent: id, scope: "memory folder", layer: "memory", before: "-", after, state: "unchanged" });

  try {
    for (const folder of listFolders(spec, env)) {
      const found = await projectOf(spec, folder, env, deps.run, rootOf);
      const project = found === null ? null : norm(await rootOf(found));
      const key = project === null ? null : await projectKey(project, home).catch(() => null);
      let roundTrip = false;
      if (project !== null) {
        roundTrip = await folderFor(spec, project, env, deps.run).then((f) => norm(f) === norm(folder), () => false);
      }
      folders.push({ folder, project, key, roundTrip });
      effect.push(row(folder, key ?? "unresolved"));
      if (key === null) {
        needsYou.push(needs("memory_folder_unresolved", `${folder} has no project key${project ? ` (project ${project} has no remote and is outside the home folder)` : ""}; adjust the project strategy in ${id}`, { agent: id, scope: folder }));
      } else if (!roundTrip) {
        needsYou.push(needs("memory_roundtrip_mismatch", `folder_for(${project}) does not give back ${folder}; adjust folder_for in ${id}`, { agent: id, scope: folder }));
      }
    }
  } catch (e) {
    return refused("memory_store_unknown", { unchanged: `Memory folders. Store ${id} could not be read`, needs: `Fix ${id}: ${message(e)}`, next: `Edit ${repo}/memory.toml, then run ${NAME} memory check-store ${id}` });
  }

  return {
    ...result("no_change", {
      effect, needsYou,
      effectNote: "No folders found.",
      unchanged: [note("memory_check_readonly", "Nothing was written; this was a dry run")],
      next: needsYou.length ? [`Fix the spec in ${repo}/memory.toml, then run ${NAME} memory check-store ${id} again`] : [`Set enabled = true for ${id} in ${repo}/memory.toml`],
    }),
    folders,
  };
}
