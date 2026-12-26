import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { note, quoteArg, refused, result } from "../commands/common.js";
import { replaceFileSync } from "../fsedit.js";
import { runGit } from "../git.js";
import { NAME } from "../name.js";
import { skippedResult, type Change, type Effect, type Result } from "../output.js";
import { lockHolderPid, withLock } from "../repo.js";
import type { SyncDeps } from "../sync.js";
import { isWithin, samePath } from "./keys.js";
import { isText } from "./merge.js";
import { isReady, memoryReady, type MemoryReady } from "./ready.js";
import { identify, memorySync, type MemorySyncDeps } from "./sync.js";
import { DELETED, recordDeletion } from "./deleted.js";
import { credentialReason } from "./guard.js";
import { decodeKey, encodeKey } from "./layout.js";

export interface ConflictEntry {
  // Clone-relative path of the conflict copy.
  path: string;
  // Clone-relative path of the live file the copy was displaced from.
  livePath: string;
  store: string;
  key: string;
  file: string;
  device: string | null;
  timestamp: string | null;
  liveExists: boolean;
}

export interface ConflictShown {
  result: Result;
  lines: string[];
  json: Record<string, unknown>;
}

const CONFLICTS = ".conflicts";
const PROTECTED_ROOTS = new Set([".git", "memory.toml", ".gitattributes", ".retired", DELETED]);
const COPY_NAME = /^(.+)\.([^/.]+)\.(\d{8}T\d{6}Z)(?:\.(\d+))?\.md$/;

const slashes = (p: string) => p.replace(/\\/g, "/");
const at = (base: string, rel: string) => join(base, ...rel.split("/"));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const decide = `${NAME} memory conflicts resolve`;
const choices = (path: string) => `Run ${decide} ${quoteArg(path)} --keep live|copy|--from <file>`;

function hasLink(clone: string, rel: string): boolean {
  let p = clone;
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

function isRegular(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function listConflictPaths(clone: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    let entries;
    try {
      entries = readdirSync(at(clone, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = `${rel}/${e.name}`;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) out.push(path);
    }
  };
  walk(CONFLICTS);
  return out.sort();
}

export function parseConflict(clone: string, rel: string): ConflictEntry {
  const path = slashes(rel);
  const parts = path.split("/");
  const store = parts[1] ?? "";
  // .conflicts/<store>/<key>/<folders...>/<file>.<device>.<stamp>.md, with the key one segment.
  const dirParts = parts.slice(2, -1);
  const name = parts[parts.length - 1] ?? "";
  const m = COPY_NAME.exec(name);
  let file = name;
  let device: string | null = null;
  let timestamp: string | null = null;
  if (m) {
    const [, rawFile, who, stamp] = m as unknown as [string, string, string, string];
    device = who;
    timestamp = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
    // Copies filed before the file name was kept whole dropped a trailing .md from it.
    const live = [store, ...dirParts, rawFile].join("/");
    file = !existsSync(at(clone, live)) && !rawFile.endsWith(".md") && existsSync(at(clone, `${live}.md`)) ? `${rawFile}.md` : rawFile;
  }
  const livePath = [store, ...dirParts, file].join("/");
  const key = decodeKey(dirParts[0] ?? "");
  const relFile = [...dirParts.slice(1), file].join("/");
  return { path, livePath, store, key, file: relFile, device, timestamp, liveExists: existsSync(at(clone, livePath)) };
}

function badPath(code: string, text: string, next: string): Result {
  return refused(code, { unchanged: `Nothing was changed. ${text}`, needs: text, next });
}

const missing = (target: string) => badPath("conflict_not_found", `No conflict copy matches ${target}`, `Run ${NAME} memory conflicts list`);

// A conflict target is a clone-relative .conflicts path, a bare <store>/... path, or an absolute path inside <clone>/.conflicts.
function conflictTarget(clone: string, target: string): { rel: string } | Result {
  const raw = target.trim();
  if (!raw) return missing(target);
  let rel = slashes(raw);
  if (isAbsolute(raw)) {
    const root = slashes(resolve(join(clone, CONFLICTS))).replace(/\/+$/, "");
    const abs = slashes(resolve(raw)).replace(/\/+$/, "");
    if (!isWithin(root, abs) || abs.length <= root.length) return missing(target);
    rel = `${CONFLICTS}/${abs.slice(root.length + 1)}`;
  } else {
    rel = rel.replace(/^(\.\/)+/, "");
    if (rel !== CONFLICTS && !rel.startsWith(`${CONFLICTS}/`)) rel = `${CONFLICTS}/${rel}`;
  }
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return badPath("unsafe_conflict_path", `${target} is not a path inside ${CONFLICTS}`, `Run ${NAME} memory conflicts list`);
  if (parts.length < 3 || hasLink(clone, rel) || !isFile(at(clone, rel))) return missing(target);
  return { rel };
}

const isRefusal = (r: { rel: string } | Result): r is Result => "status" in r;

function liveSafe(clone: string, entry: ConflictEntry): Result | null {
  const parts = entry.livePath.split("/");
  const bad = parts.some((p) => p === "" || p === "." || p === "..")
    || PROTECTED_ROOTS.has(entry.store.toLowerCase()) || hasLink(clone, entry.livePath);
  return bad ? badPath("unsafe_conflict_path", `${entry.path} points at ${entry.livePath}, which ${NAME} will not write`, `Run ${NAME} memory conflicts list`) : null;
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

// Remove empty folders from `from` up to and including `stop`.
function pruneEmpty(from: string, stop: string): void {
  for (let dir = from; isWithin(stop, dir); dir = dirname(dir)) {
    try {
      if (readdirSync(dir).length) return;
      rmdirSync(dir);
    } catch {
      return;
    }
    if (samePath(dir, stop) || dirname(dir) === dir) return;
  }
}

async function git(clone: string, args: string[], identity = false): Promise<void> {
  const r = await runGit(clone, args, identity ? { configIdentity: true } : {});
  if (r.status !== 0) throw new Error(r.stderr.trim() || `git ${args[0]} failed`);
}

// Stage what changed under these paths. A path that is neither on disk nor tracked has nothing to stage.
async function stage(clone: string, rels: string[]): Promise<void> {
  const known: string[] = [];
  for (const rel of rels) {
    if (existsSync(at(clone, rel)) || (await runGit(clone, ["ls-files", "--", rel])).stdout) known.push(rel);
  }
  if (known.length) await git(clone, ["add", "-A", "--", ...known]);
}

async function commitStaged(clone: string, msg: string): Promise<void> {
  if ((await runGit(clone, ["diff", "--cached", "--quiet"])).status === 1) await git(clone, ["commit", "-q", "--no-verify", "-m", msg], true);
}

export async function memoryConflictsList(_deps: SyncDeps = {}): Promise<Result & { conflicts?: ConflictEntry[] }> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const conflicts = listConflictPaths(ready.repo).map((p) => parseConflict(ready.repo, p));
  const effect: Effect[] = conflicts.map((c) => ({
    item: c.path, agent: c.store, scope: c.key || c.store, layer: "memory", before: "conflict copy",
    after: `vs ${c.livePath} (${c.device ?? "unknown"}${c.timestamp ? `, ${c.timestamp}` : ""})`, state: "unchanged",
  }));
  const first = conflicts[0];
  return {
    ...result("no_change", {
      effect, changedText: "Nothing.", effectNote: "No conflict copies.",
      unchanged: [note("memory_conflicts_listed", `${conflicts.length} conflict cop${conflicts.length === 1 ? "y" : "ies"}`)],
      next: first ? [`Run ${NAME} memory conflicts show ${quoteArg(first.path)}`, choices(first.path)] : [],
    }),
    conflicts,
  };
}

export async function memoryConflictsShow(target: string, _deps: SyncDeps = {}): Promise<Result | ConflictShown> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { repo: clone } = ready;
  const found = conflictTarget(clone, target);
  if (isRefusal(found)) return found;
  const entry = parseConflict(clone, found.rel);
  const copyBuf = readFileSync(at(clone, entry.path));
  const liveBuf = entry.liveExists && isFile(at(clone, entry.livePath)) ? readFileSync(at(clone, entry.livePath)) : null;
  const binary = !isText(copyBuf) || !isText(liveBuf);

  let diff: string | null = null;
  if (!binary && liveBuf !== null) {
    // git exits 1 when the files differ and 0 when they match; anything else is an error
    const r = await runGit(clone, ["diff", "--no-index", "--no-color", "--", entry.livePath, entry.path]);
    if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr.trim() || "git diff failed");
    diff = r.stdout;
  }

  const lines = [
    "",
    `Live: ${entry.livePath}${liveBuf === null ? " (missing)" : ""}`,
    `Copy: ${entry.path}${entry.device ? ` (${entry.device}${entry.timestamp ? `, ${entry.timestamp}` : ""})` : ""}`,
    "",
  ];
  if (binary) lines.push(`Binary content: the live file is ${liveBuf === null ? "missing" : `${liveBuf.length} bytes`}, the copy is ${copyBuf.length} bytes.`);
  else if (liveBuf === null) lines.push("The live file is missing. The copy holds:", "", ...copyBuf.toString("utf8").replace(/\n$/, "").split("\n"));
  else if (diff) lines.push(...diff.split("\n"));
  else lines.push("The copy matches the live file.");

  return {
    result: result("no_change", {
      changedText: "Nothing.", effectNote: "Read only. Nothing was written.", next: [choices(entry.path)],
    }),
    lines,
    json: {
      conflict: entry,
      live: !binary && liveBuf !== null ? liveBuf.toString("utf8") : null,
      copy: !binary ? copyBuf.toString("utf8") : null,
      binary,
      diff,
    },
  };
}

const dryRun = (eff: Effect, where: string): Result =>
  result("planned", {
    plannedExit: 0, changedText: "Nothing. This is a dry run.", effect: [eff],
    unchanged: [note("dry_run", `${where}. --dry-run writes nothing`)], next: ["Run the same command without --dry-run."],
  });

export async function memoryConflictsResolve(
  target: string, opts: { keep?: string; from?: string; dryRun?: boolean }, deps: MemorySyncDeps = {},
): Promise<Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { repo: clone, device } = ready;

  if ((opts.keep === undefined) === (opts.from === undefined)) {
    return refused("usage", {
      unchanged: "Nothing was changed. Pass exactly one of --keep or --from",
      needs: "Pass --keep live, --keep copy, or --from <file> (or --from - for stdin)",
      next: `Run ${decide} ${quoteArg(target)} --keep live|copy|--from <file>`,
    });
  }
  if (opts.keep !== undefined && opts.keep !== "live" && opts.keep !== "copy") {
    return refused("usage", {
      unchanged: `Nothing was changed. --keep takes live or copy, not ${opts.keep}`,
      needs: "Pass --keep live or --keep copy",
      next: `Run ${decide} ${quoteArg(target)} --keep live|copy`,
    });
  }

  const found = conflictTarget(clone, target);
  if (isRefusal(found)) return found;
  const entry = parseConflict(clone, found.rel);
  const unsafe = liveSafe(clone, entry);
  if (unsafe) return unsafe;

  let fromBuf: Buffer | null = null;
  let fromLabel = "";
  if (opts.from !== undefined) {
    if (opts.from === "-") {
      fromLabel = "stdin";
      if (!opts.dryRun) {
        try {
          fromBuf = deps.stdin !== undefined ? Buffer.from(deps.stdin) : readFileSync(0);
        } catch (e) {
          return refused("file_missing", { unchanged: `Nothing was changed. Could not read stdin (${message(e)})`, needs: "Pipe the merged content in, or pass --from <file>", next: `Run ${decide} ${quoteArg(target)} --from <file>` });
        }
      }
    } else {
      const file = resolve(deps.cwd ?? process.cwd(), opts.from);
      fromLabel = file;
      if (!isRegular(file)) {
        return refused("file_missing", { unchanged: `Nothing was changed. ${file} is not a file`, needs: "Pass --from <file> with a file that exists", next: `Run ${decide} ${quoteArg(target)} --from <file>` });
      }
      fromBuf = readFileSync(file);
    }
  }
  // Merged content goes straight into the sync repo, so it passes the same credential guard as every synced file.
  const heldBy = fromBuf === null ? null : credentialReason(entry.file, fromBuf);
  if (heldBy !== null) {
    return refused("memory_file_held", {
      unchanged: `Nothing was changed. The content from ${fromLabel} was not written because ${heldBy}`,
      needs: "Remove the credential from the merged content, then resolve again",
      next: `Run ${decide} ${quoteArg(target)} --from <file>`,
    });
  }

  const after = opts.keep === "live" ? "live file kept, conflict copy removed"
    : opts.keep === "copy" ? "live file replaced by the conflict copy, copy removed"
      : `live file replaced by ${fromLabel}, conflict copy removed`;
  const eff: Effect = {
    item: entry.livePath, agent: entry.store, scope: entry.key || entry.store, layer: "memory",
    before: `conflict copy ${entry.path}`, after, state: opts.dryRun ? "planned" : "applied",
  };
  if (opts.dryRun) return dryRun(eff, join(clone, entry.path));

  const locked = await withLock(async () => {
    if (!isFile(at(clone, entry.path))) return { missing: true as const };
    await identify(clone, device.device);
    const liveAbs = at(clone, entry.livePath);
    if (opts.keep === "copy") writeAtomic(liveAbs, readFileSync(at(clone, entry.path)));
    else if (fromBuf !== null) writeAtomic(liveAbs, fromBuf);
    rmSync(at(clone, entry.path), { force: true });
    pruneEmpty(dirname(at(clone, entry.path)), at(clone, CONFLICTS));
    await stage(clone, [entry.path, ...(opts.keep === "live" ? [] : [entry.livePath])]);
    await commitStaged(clone, `${NAME}: resolve memory conflict ${entry.path}`);
    return { missing: false as const };
  }, { name: "memory.lock" });
  if (locked === "busy") return skippedResult("memory_sync_busy", "memory conflicts resolve", lockHolderPid({ name: "memory.lock" }));
  if (locked.missing) return missing(target);

  const synced = await memorySync(deps);
  const changed: Change[] = [
    { operation: "resolve", item: entry.livePath, summary: `Resolved the conflict on ${entry.livePath} (${after})` },
    ...synced.changed,
  ];
  return result("applied", { changed, effect: [eff, ...synced.effect], unchanged: synced.unchanged, needsYou: synced.needsYou, next: synced.next });
}

function filesUnder(dir: string, prefix: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isSymbolicLink()) return [];
    if (e.isDirectory()) return filesUnder(join(dir, e.name), `${prefix}/${e.name}`);
    return e.isFile() ? [`${prefix}/${e.name}`] : [];
  });
}

function removeTarget(ready: MemoryReady, target: string): { rel: string } | Result {
  const clone = ready.repo;
  const raw = target.trim();
  const unsafe = (text: string) => badPath("unsafe_memory_path", text, `Run ${NAME} memory status`);
  let rel = slashes(raw);
  if (raw && isAbsolute(raw)) {
    const root = slashes(resolve(clone)).replace(/\/+$/, "");
    const abs = slashes(resolve(raw)).replace(/\/+$/, "");
    if (!isWithin(root, abs) || abs.length <= root.length) return unsafe(`${target} is not inside the memory repo ${clone}`);
    rel = abs.slice(root.length + 1);
  }
  rel = rel.replace(/^\/+|\/+$/g, "");
  if (!rel) return refused("usage", { unchanged: "Nothing was removed. No path was given", needs: "Pass the path of a synced file or project folder", next: `Run ${NAME} memory rm <store>/<key>` });
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return unsafe(`${target} has a . or .. part`);
  const root = segments[0]!;
  if (root === CONFLICTS) {
    return refused("use_conflicts_resolve", {
      unchanged: "Nothing was removed. Conflict copies are cleared by resolving them",
      needs: `Use ${decide} <path> --keep live|copy|--from <file>`, next: `Run ${NAME} memory conflicts list`,
    });
  }
  if (PROTECTED_ROOTS.has(root.toLowerCase())) return unsafe(`${root} is memory repo bookkeeping, not synced memory`);
  if (segments.length < 2) return unsafe(`${rel} is a whole store; name a file or a project folder inside it, such as ${rel}/<key>`);
  // A key may be written as it reads (claude/github.com/o/r/x.md); the repo keeps it as one segment.
  if (!existsSync(at(clone, rel))) {
    const rest = segments.slice(1).join("/");
    let keys: string[] = [];
    try {
      keys = readdirSync(at(clone, root));
    } catch {
      keys = [];
    }
    const key = keys.map(decodeKey).filter((k) => rest === k || rest.startsWith(`${k}/`)).sort((a, b) => b.length - a.length)[0];
    if (key !== undefined) rel = [root, encodeKey(key), ...(rest === key ? [] : [rest.slice(key.length + 1)])].join("/");
  }
  if (hasLink(clone, rel)) return unsafe(`${rel} is or sits under a symlink`);
  if (!existsSync(at(clone, rel))) {
    return refused("memory_path_missing", { unchanged: `Nothing was removed. ${rel} is not in the memory repo`, needs: `Check the path in ${clone}`, next: `Run ${NAME} memory status` });
  }
  return { rel };
}

export async function memoryRm(target: string, opts: { dryRun?: boolean; yes?: boolean }, deps: MemorySyncDeps = {}): Promise<Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const { repo: clone, device } = ready;
  const found = removeTarget(ready, target);
  if (isRefusal(found)) return found;
  const { rel } = found;
  const segments = rel.split("/");
  const abs = at(clone, rel);
  const isDir = lstatSync(abs).isDirectory();
  const count = isDir ? filesUnder(abs, rel).length : 1;

  const eff: Effect = {
    item: rel, agent: segments[0]!, scope: segments.slice(1).join("/"), layer: "memory",
    before: isDir ? `${count} file${count === 1 ? "" : "s"}` : "present", after: "absent",
    state: opts.dryRun || (isDir && !opts.yes) ? "planned" : "applied",
  };
  if (opts.dryRun) return dryRun(eff, abs);
  if (isDir && !opts.yes) {
    return result("planned", {
      plannedExit: 2, changedText: "Nothing. Pass --yes to remove this folder everywhere.", effect: [eff],
      unchanged: [note("needs_confirmation", `Removing ${rel} deletes ${count} synced file${count === 1 ? "" : "s"} across devices`)],
      next: [`Run ${NAME} memory rm ${quoteArg(rel)} --yes`],
    });
  }

  const locked = await withLock(async () => {
    if (!existsSync(abs)) return { missing: true as const };
    await identify(clone, device.device);
    const when = (deps.now ?? deps.clock ?? (() => new Date()))();
    for (const f of lstatSync(abs).isDirectory() ? filesUnder(abs, rel) : [rel]) recordDeletion(clone, f, readFileSync(at(clone, f)), device.device, when);
    rmSync(abs, { recursive: true, force: true });
    await stage(clone, [rel, DELETED]);
    await commitStaged(clone, `${NAME}: remove ${rel} from memory`);
    return { missing: false as const };
  }, { name: "memory.lock" });
  if (locked === "busy") return skippedResult("memory_sync_busy", "memory rm", lockHolderPid({ name: "memory.lock" }));
  if (locked.missing) {
    return refused("memory_path_missing", { unchanged: `Nothing was removed. ${rel} is no longer in the memory repo`, needs: `Check the path in ${clone}`, next: `Run ${NAME} memory status` });
  }

  const synced = await memorySync(deps);
  const changed: Change[] = [{ operation: "remove", item: rel, summary: `Removed ${rel} from memory` }, ...synced.changed];
  return result("applied", { changed, effect: [eff, ...synced.effect], unchanged: synced.unchanged, needsYou: synced.needsYou, next: synced.next });
}
