import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { note, refused, result } from "../commands/common.js";
import { checkoutAt } from "../device.js";
import { repoAbove } from "../gitindex.js";
import { NAME } from "../name.js";
import { skippedResult, type Change, type Effect, type Result } from "../output.js";
import { lockHolderPid } from "../repo.js";
import { parseMemoryConfig, type MemoryConfig } from "./config.js";
import { FILES } from "./files.js";
import { commitMemoryToml, editMemoryTable } from "./instructions.js";
import { projectKey } from "./keys.js";
import { isReady, memoryReady } from "./ready.js";
import { HOME_KEY, parseFilePaths, type FileStoreSpec } from "./spec.js";
import { memorySync, type MemorySyncDeps } from "./sync.js";

const STORE = FILES.id;
type Paths = Record<string, string[]>;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const storeOf = (cfg: MemoryConfig): FileStoreSpec =>
  (cfg.stores.find((s): s is FileStoreSpec => s.id === STORE && s.kind === "files") ?? FILES);
const pathsOf = (spec: FileStoreSpec): Paths => (spec.placement.from === "paths" ? spec.placement.paths : {});

function block(enabled: boolean, paths: Paths): string | null {
  const keys = Object.keys(paths).sort();
  if (enabled && keys.length === 0) return null;
  const lines = enabled ? [] : ["[files]", "enabled = false"];
  if (keys.length) lines.push(...(lines.length ? [""] : []), "[files.paths]", ...keys.map((k) => `${JSON.stringify(k)} = ${JSON.stringify(paths[k])}`));
  return lines.join("\n") + "\n";
}

const inside = (base: string, abs: string): string | null => {
  const rel = relative(base, abs);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : null;
};

// A path on disk, relative to the working folder or absolute. Inside a git checkout it belongs to that project, at the
// same place in its checkout on every device; elsewhere under home it belongs to "~", at the same place under home.
async function locate(input: string, cwd: string, home: string): Promise<{ key: string; rel: string }> {
  const abs = resolve(cwd, input);
  const top = repoAbove(abs);
  const rel = top === null ? null : inside(top, abs);
  if (top === null || rel === null) {
    const underHome = inside(home, abs);
    if (underHome === null) throw new Error(`${abs} is neither inside a git checkout nor under your home folder, so it has no place on other devices`);
    return { key: HOME_KEY, rel: parseFilePaths([underHome])[0]! };
  }
  const main = await checkoutAt(top).then((c) => c.path, () => top);
  const key = await projectKey(main, home).catch(() => null);
  if (key === null) throw new Error(`${main} has no project key; give it a git remote or move it under your home folder`);
  return { key, rel: parseFilePaths([rel])[0]! };
}

export async function filesList(): Promise<Result & { files?: { enabled: boolean; paths: Paths } }> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const spec = storeOf(ready.cfg);
  const rows = Object.entries(pathsOf(spec)).flatMap(([key, paths]) => paths.map((p) => ({ key, p })));
  const effect: Effect[] = rows.map(({ key, p }) => ({
    item: p, agent: STORE, scope: key, layer: "memory", before: "-", after: spec.enabled ? "syncs" : "disabled", state: "unchanged",
  }));
  return {
    ...result("no_change", {
      effect, changedText: "Nothing.", effectNote: `No synced paths. Add one with ${NAME} files add <path>.`,
      unchanged: [note("files_listed", `${rows.length} synced path${rows.length === 1 ? "" : "s"}${spec.enabled ? "" : " (the store is disabled)"}`)],
      next: [],
    }),
    files: { enabled: spec.enabled, paths: pathsOf(spec) },
  };
}

async function change(verb: "add" | "remove", inputs: string[], opts: { dryRun?: boolean }, deps: MemorySyncDeps): Promise<Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { repo, device } = ready;
  const tomlPath = join(repo, "memory.toml");
  const env = deps.env ?? process.env;
  const home = env.HOME ?? env.USERPROFILE ?? homedir();

  let wanted: { key: string; rel: string }[];
  try {
    wanted = await Promise.all(inputs.map((i) => locate(i, deps.cwd ?? process.cwd(), home)));
  } catch (e) {
    return refused("invalid_synced_path", {
      unchanged: `memory.toml was not changed. ${message(e)}`,
      needs: "Give a file or folder under your home folder or inside a git checkout",
      next: `Run ${NAME} files ${verb} --help`,
    });
  }

  const has = (paths: Paths, w: { key: string; rel: string }) => (paths[w.key] ?? []).includes(w.rel);
  const nextPaths = (current: Paths): Paths => {
    const paths: Paths = Object.fromEntries(Object.entries(current).map(([k, v]) => [k, [...v]]));
    for (const w of wanted) {
      const cur = paths[w.key] ?? [];
      paths[w.key] = verb === "add" ? [...new Set([...cur, w.rel])] : cur.filter((p) => p !== w.rel);
      if (paths[w.key]!.length === 0) delete paths[w.key];
    }
    return paths;
  };
  const edit = (text: string) => {
    const spec = storeOf(parseMemoryConfig(text));
    return editMemoryTable(text, "files", null, block(spec.enabled, nextPaths(pathsOf(spec)))).text;
  };

  const before = pathsOf(storeOf(parseMemoryConfig(readFileSync(tomlPath, "utf8"))));
  if (verb === "remove") {
    const missing = wanted.filter((w) => !has(before, w));
    if (missing.length) {
      return refused("unknown_synced_path", {
        unchanged: `memory.toml was not changed. ${missing.map((w) => `${w.rel} (${w.key})`).join(", ")} ${missing.length === 1 ? "is" : "are"} not synced`,
        needs: `Name a path ${NAME} files list shows`,
        next: `Run ${NAME} files list`,
      });
    }
  }
  const after = nextPaths(before);
  const eff: Effect[] = wanted.map((w) => ({
    item: w.rel, agent: STORE, scope: w.key, layer: "memory",
    before: has(before, w) ? "syncs" : "absent", after: has(after, w) ? "syncs" : "absent",
    state: opts.dryRun ? "planned" : "applied",
  }));
  if (wanted.every((w) => has(before, w) === has(after, w))) {
    return result("no_change", {
      changedText: "Nothing.", effect: eff.map((e) => ({ ...e, state: "unchanged" })),
      unchanged: [note("in_sync", `memory.toml already syncs ${wanted.map((w) => w.rel).join(", ")}`)],
    });
  }
  if (opts.dryRun) {
    return result("planned", {
      plannedExit: 0, changedText: "Nothing. This is a dry run.", effect: eff,
      unchanged: [note("dry_run", `${tomlPath}. --dry-run writes nothing`)],
      next: ["Run the same command without --dry-run."],
    });
  }

  const listed = wanted.map((w) => `${w.rel} (${w.key})`).join(", ");
  const locked = await commitMemoryToml(repo, device.device, edit, `${verb} synced ${wanted.map((w) => w.rel).join(", ")}`);
  if (locked === "busy") return skippedResult("memory_sync_busy", `files ${verb}`, lockHolderPid({ name: "memory.lock" }));

  const synced = await memorySync(deps);
  const changed: Change[] = [
    { operation: verb === "add" ? "write" : "remove", item: STORE, summary: `${verb === "add" ? "Added" : "Removed"} synced path${wanted.length === 1 ? "" : "s"} ${listed} in [files] of memory.toml` },
    ...synced.changed,
  ];
  const kept = verb === "remove"
    ? [note("synced_copies_kept", `Files already synced stay on every device and in the memory repo; delete them everywhere with ${NAME} memory rm ${STORE}/<key> --yes`)]
    : [];
  return result("applied", {
    changed, effect: [...eff, ...synced.effect], unchanged: [...kept, ...synced.unchanged], needsYou: synced.needsYou, next: synced.next,
  });
}

export const filesAdd = (paths: string[], opts: { dryRun?: boolean } = {}, deps: MemorySyncDeps = {}) => change("add", paths, opts, deps);
export const filesRemove = (paths: string[], opts: { dryRun?: boolean } = {}, deps: MemorySyncDeps = {}) => change("remove", paths, opts, deps);
