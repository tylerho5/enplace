import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { gitBin, gitEnv, runGit } from "./git.js";
import { indexKey, indexView, peekIndexView, tracks, type IndexAt } from "./gitindex.js";
import { NAME } from "./name.js";
import type { NeedsYou } from "./output.js";

export class TrackedPathError extends Error {
  constructor(readonly path: string) {
    super(`${path} is tracked by git`);
    this.name = "TrackedPathError";
  }
}

// The tracked check could not run (no git, a timeout, a permission error): refuse rather than write blind.
export class TrackedCheckError extends Error {
  constructor(readonly path: string, readonly why: string) {
    super(`${path}: could not check whether git tracks it (${why})`);
    this.name = "TrackedCheckError";
  }
}

export type TrackedStatus = "tracked" | "untracked" | "unknown";

// The nearest ancestor that exists, so a deleted folder does not hide the repo that tracks the path.
function anchorDir(path: string): string {
  let dir = dirname(path);
  for (;;) {
    if (existsSync(dir)) return dir;
    const up = dirname(dir);
    if (up === dir) return dir;
    dir = up;
  }
}

// A path with no .git above it cannot be tracked, so the common device store costs no git process.
function insideRepo(path: string): boolean {
  let dir = dirname(path);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

// Pathspec relative to the anchor, or null when the two are on unrelated roots (a different Windows drive).
function pathspec(anchor: string, path: string): string | null {
  const rel = relative(anchor, path);
  if (isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) return null;
  return rel;
}

function classify(status: number | null, stderr: string, error: Error | undefined): TrackedStatus {
  if (error) return "unknown";
  if (status === 0) return "tracked";
  if (status === 1) return "untracked";
  if (status === 128 && /not a git repository/i.test(stderr)) return "untracked";
  return "unknown";
}

// The path a write lands on: the file's real target, else its real parent plus the name it will get.
// A guard must see the physical location, or a store reached through a symlinked folder hides the repo
// that tracks it.
async function resolveWritePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    try {
      return join(await realpath(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

function resolveWritePathSync(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

// The answer `git ls-files --error-unmatch` would give, from a loaded view; null when the view cannot tell.
function fromView(at: IndexAt | null, rel: string): TrackedStatus | null {
  const key = at && indexKey(at, rel, true);
  return at && key !== null ? (tracks(at.view, key) ? "tracked" : "untracked") : null;
}

async function statusOf(path: string, bin: string): Promise<TrackedStatus> {
  if (!insideRepo(path)) return "untracked";
  const anchor = anchorDir(path);
  const rel = pathspec(anchor, path);
  if (rel === null) return "untracked";
  const seen = bin === "git" ? fromView(await indexView(anchor), rel) : null;
  if (seen) return seen;
  const r = await runGit(anchor, ["ls-files", "--error-unmatch", "--", rel], { bin }).catch((e: unknown) => ({
    status: null, stdout: "", stderr: "", error: e as Error,
  }));
  return classify(r.status, r.stderr, (r as { error?: Error }).error);
}

function statusOfSync(path: string, bin: string): TrackedStatus {
  if (!insideRepo(path)) return "untracked";
  const anchor = anchorDir(path);
  const rel = pathspec(anchor, path);
  if (rel === null) return "untracked";
  const seen = bin === "git" ? fromView(peekIndexView(anchor), rel) : null;
  if (seen) return seen;
  const r = spawnSync(bin === "git" ? gitBin() : bin, ["ls-files", "--error-unmatch", "--", rel], { cwd: anchor, encoding: "utf8", env: gitEnv(), windowsHide: true, timeout: 10_000 });
  return classify(r.status, r.stderr ?? "", r.error);
}

function combineStatus(a: TrackedStatus, b: TrackedStatus): TrackedStatus {
  if (a === "tracked" || b === "tracked") return "tracked";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "untracked";
}

export async function trackedStatus(path: string, bin = "git"): Promise<TrackedStatus> {
  const entry = join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path));
  const target = await resolveWritePath(path);
  const first = await statusOf(entry, bin);
  return entry === target ? first : combineStatus(first, await statusOf(target, bin));
}

// The synchronous twin, for device stores whose writers are synchronous by design.
export function trackedStatusSync(path: string, bin = "git"): TrackedStatus {
  let parent: string;
  try {
    parent = realpathSync(dirname(path));
  } catch {
    parent = dirname(path);
  }
  const entry = join(parent, basename(path));
  const target = resolveWritePathSync(path);
  const first = statusOfSync(entry, bin);
  return entry === target ? first : combineStatus(first, statusOfSync(target, bin));
}

export const trackedNeedsYou = (path: string, why?: string): NeedsYou => ({
  reason_code: "tracked_config",
  action: why
    ? `${path} is tracked by git and ${NAME} could not check it again (${why}); it did not write there. Fix the checkout, then sync again.`
    : `${path} is tracked by git; ${NAME} did not write device data there. Untrack it, then sync again.`,
});

// Device data (ownership state, journal, credential fallback) must never land in a tracked file.
export function storeBlock(path: string): NeedsYou | null {
  const status = trackedStatusSync(path);
  if (status === "untracked") return null;
  if (status === "tracked") return trackedNeedsYou(path);
  return trackedNeedsYou(path, "git is unavailable or failed");
}

// A credential store must refuse rather than write into a tracked file.
export async function assertWritableStore(path: string): Promise<void> {
  const status = await trackedStatus(path);
  if (status === "tracked") throw new TrackedPathError(path);
  if (status === "unknown") throw new TrackedCheckError(path, "git is unavailable or failed");
}

async function readOrNull(path: string, encoding: BufferEncoding): Promise<string | null> {
  return (await readRawOrNull(path))?.toString(encoding) ?? null;
}

async function readRawOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export class EditConflictError extends Error {
  constructor(readonly path: string) {
    super(`${path} kept changing while ${NAME} was writing it`);
    this.name = "EditConflictError";
  }
}

export type Transform = (current: string | null) => string | null | undefined;

export interface EditOptions {
  beforeReplace?: (path: string) => void | Promise<void>;
  // Windows Task Scheduler XML must be UTF-16LE with a BOM; every other file is UTF-8.
  encoding?: BufferEncoding;
  // For tests and callers that resolve git themselves.
  gitBin?: string;
  // Lets a tracked path through: runs after the re-read, before the rename, and must set the skip-worktree flag or throw.
  // `current` is the content the rename replaces and `currentRaw` its undecoded bytes.
  overlay?: (next: string, current: string | null, currentRaw: Buffer | null) => Promise<void>;
  replace?: ReplaceOptions;
}

const TRANSIENT_REPLACE = new Set(["EPERM", "EBUSY", "EACCES"]);
const REPLACE_DELAYS_MS = [5, 10, 20, 40, 80, 120, 200, 300] as const;
const sleepWord = new Int32Array(new SharedArrayBuffer(4));

export interface ReplaceOptions {
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  stillCurrent?: () => boolean | Promise<boolean>;
}

export interface ReplaceSyncOptions {
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
  renameSync?: (from: string, to: string) => void;
  sleepSync?: (ms: number) => void;
  stillCurrent?: () => boolean;
}

const retryableReplace = (e: unknown, platform: NodeJS.Platform) =>
  platform === "win32" && TRANSIENT_REPLACE.has((e as NodeJS.ErrnoException | null)?.code ?? "");

// Windows rejects rename over a file another process has open for reading; retry brief locks before giving up.
export async function replaceFile(from: string, to: string, opts: ReplaceOptions = {}): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  const delays = opts.delaysMs ?? REPLACE_DELAYS_MS;
  const mv = opts.rename ?? rename;
  const pause = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; ; i++) {
    try {
      await mv(from, to);
      return true;
    } catch (e) {
      if (!retryableReplace(e, platform) || i >= delays.length) throw e;
      await pause(delays[i]!);
      if (opts.stillCurrent && !(await opts.stillCurrent())) return false;
    }
  }
}

export function replaceFileSync(from: string, to: string, opts: ReplaceSyncOptions = {}): boolean {
  const platform = opts.platform ?? process.platform;
  const delays = opts.delaysMs ?? REPLACE_DELAYS_MS;
  const mv = opts.renameSync ?? renameSync;
  const pause = opts.sleepSync ?? ((ms: number) => { Atomics.wait(sleepWord, 0, 0, ms); });
  for (let i = 0; ; i++) {
    try {
      mv(from, to);
      return true;
    } catch (e) {
      if (!retryableReplace(e, platform) || i >= delays.length) throw e;
      pause(delays[i]!);
      if (opts.stillCurrent && !opts.stillCurrent()) return false;
    }
  }
}

// undefined keeps the file, null deletes it. Re-reads before replacing and retries once if the file moved underneath.
// The tracked check is a snapshot: git can start tracking the path before the rename lands.
export async function editFile(given: string, transform: Transform, opts: EditOptions = {}): Promise<boolean> {
  const path = await resolveWritePath(given);
  const status = await statusOf(path, opts.gitBin ?? "git");
  const overlay = status === "tracked" ? opts.overlay : undefined;
  if (status === "tracked" && !overlay) throw new TrackedPathError(given);
  if (status === "unknown") throw new TrackedCheckError(given, "git is unavailable or failed");
  const encoding = opts.encoding ?? "utf8";
  for (let attempt = 0; attempt < 2; attempt++) {
    const currentRaw = await readRawOrNull(path);
    const current = currentRaw?.toString(encoding) ?? null;
    const next = transform(current);
    if (next === undefined || next === current) return false;
    if (next === null) {
      if (overlay) throw new TrackedPathError(given);
      await opts.beforeReplace?.(path);
      if ((await readOrNull(path, encoding)) !== current) continue;
      await rm(path, { force: true });
      return true;
    }
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${NAME}-${process.pid}`;
    const mode = (await stat(path).catch(() => null))?.mode;
    const unchanged = async () => (await readOrNull(path, encoding)) === current;
    try {
      await writeFile(tmp, next, { encoding });
      if (mode !== undefined) await chmod(tmp, mode & 0o7777);
      await opts.beforeReplace?.(path);
      if (!(await unchanged())) {
        await rm(tmp, { force: true });
        continue;
      }
      await overlay?.(next, current, currentRaw);
      if (!(await replaceFile(tmp, path, { ...opts.replace, stillCurrent: unchanged }))) {
        await rm(tmp, { force: true });
        continue;
      }
    } catch (e) {
      // A failed write must not leave the new content beside the destination.
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
    return true;
  }
  throw new EditConflictError(given);
}
