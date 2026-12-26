import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Env } from "../agents/registry.js";
import { needs, note, quoteArg, result } from "../commands/common.js";
import { checkoutAt, discoverCheckouts, type Checkout, type Device } from "../device.js";
import { loadState, seenCheckouts } from "../state.js";
import { runCommand, type Runner } from "../exec.js";
import { failure, gitBin, gitEnv, memoGitState, runGit, type GitResult } from "../git.js";
import { appendJournal, utc, type JournalEvent } from "../journal.js";
import { NAME } from "../name.js";
import { skippedResult, type Change, type NeedsYou, type Result, type Unchanged } from "../output.js";
import { redactUrl } from "../redact.js";
import { classifyRemote, lockHolderPid, remoteReasonLine, withLock } from "../repo.js";
import type { SyncDeps } from "../sync.js";
import { centralUrl, hubNetworkEnv, isHubUnreachable, mirrorDivergedAction } from "./central.js";
import { loadMemoryConfig, type MemoryConfig } from "./config.js";
import { DELETED, displayPath, readDeletion } from "./deleted.js";
import { conflictPath, copyIn, copyOut, forgetManifest, missingFiles, type Collision } from "./copy.js";
import { discover } from "./discover.js";
import { claimedRoots, fileHooks, registeredInstructions } from "./files.js";
import { clonePath, keyDir, normalizeLayout } from "./layout.js";
import { HOME_KEY, type FileStoreSpec } from "./spec.js";
import { isExcluded, projectKey, samePath } from "./keys.js";
import { decideFallback, mergeFetched, mergeIndex, type ConflictInput, type Resolution } from "./merge.js";
import { isReady, memoryReady, type MemoryReady } from "./ready.js";
import { applyFallback, resolveConflict } from "./resolver.js";
import { loadMemoryState, saveMemoryState } from "./state.js";

export interface MemorySyncDeps extends SyncDeps {
  now?: () => Date;
  beforePush?: () => Promise<void>;
  beforeMirrorPush?: () => Promise<void>;
}

const FETCH_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 30_000;
const PUSH_RETRIES = 3;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const REPORT_COPY_OUT_FAILURES_AFTER = 3;
const STALE_INDEX_LOCK_MS = 2 * 60_000;
const MIRROR_TIMEOUT_MS = 15_000;
const DELETE_SETTLE_MS = 2_000;
const MIRROR_RETRY_MS = 60_000;
const MIRROR_RETRY_MAX_MS = 30 * 60_000;
const MIRROR_REMOTE = "mirror";
const ADD_CHUNK = 200;
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Instruction files are agent behavior, not facts: a conflict keeps the newer side and files the other as a conflict copy.
const NO_RESOLVER: Resolution = { kind: "fallback", reason: "instruction files are not merged by the resolver" };
const at = (base: string, rel: string) => join(base, ...rel.split("/"));

function filesIn(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function must(clone: string, args: string[], configIdentity = false): Promise<GitResult> {
  const r = await runGit(clone, args, { configIdentity });
  if (r.status !== 0) throw failure(args, r);
  return r;
}

async function network(clone: string, args: string[], timeoutMs: number, env?: Env, signal?: AbortSignal): Promise<GitResult> {
  return runGit(clone, args, { timeoutMs, ...(env ? { env } : {}), ...(args[0] === "fetch" && signal ? { signal } : {}) }).catch((e: unknown) => ({ status: -1, stdout: "", stderr: message(e) }));
}

// HEAD and remote-tracking refs are in gitStateKey, so a repeat read between writes costs a stat; a bare sha is not.
function head(clone: string, ref = "HEAD"): Promise<string | null> {
  const read = async () => {
    const r = await runGit(clone, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
    return r.status === 0 ? r.stdout : null;
  };
  return ref === "HEAD" || ref.startsWith("refs/remotes/") ? memoGitState(clone, `memory-head\0${ref}`, read) : read();
}

const count = async (clone: string, range: string, ...flags: string[]) =>
  Number((await must(clone, ["rev-list", "--count", ...flags, range])).stdout);

export interface ClonePaths {
  indexLock: string;
  mergeHead: string;
  attributes: string;
}

const inClone = (clone: string, path: string) => (isAbsolute(path) ? path : join(clone, path));

// rev-parse follows the gitfile, so an operation asks for every fixed path it needs in one call.
async function clonePaths(clone: string): Promise<ClonePaths> {
  const out = (await must(clone, ["rev-parse", "--git-path", "index.lock", "--git-path", "MERGE_HEAD", "--git-path", "info/attributes"])).stdout.split("\n");
  return { indexLock: out[0] ?? "", mergeHead: out[1] ?? "", attributes: out[2] ?? "" };
}

// Only this pass writes the clone and it holds memory.lock, so an old index.lock is from a killed git.
async function clearStaleIndexLock(clone: string, paths: ClonePaths): Promise<void> {
  const file = inClone(clone, paths.indexLock);
  try {
    if (Date.now() - statSync(file).mtimeMs >= STALE_INDEX_LOCK_MS) rmSync(file, { force: true });
  } catch {
    // no lock
  }
}

async function recoverMerge(clone: string, paths: ClonePaths): Promise<void> {
  if (!existsSync(inClone(clone, paths.mergeHead))) return;
  if ((await runGit(clone, ["merge", "--abort"])).status !== 0) await must(clone, ["reset", "-q", "--merge"]);
}

const NO_EOL_CONVERSION = "* -text";

// Memory is byte-for-byte: a clone that converted line endings would differ from the native files it mirrors.
export async function identify(clone: string, device: string, paths?: ClonePaths): Promise<void> {
  const local = await runGit(clone, ["config", "--local", "--list"]);
  const cur = new Map(local.stdout.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const));
  const set = async (want: Record<string, string>) => {
    for (const [key, value] of Object.entries(want)) if (cur.get(key) !== value) await must(clone, ["config", key, value]);
  };
  await set({ "user.name": device, "user.email": `${device}@${NAME}` });
  const attrsFile = inClone(clone, (paths ?? (await clonePaths(clone))).attributes);
  const attrsText = existsSync(attrsFile) ? readFileSync(attrsFile, "utf8") : "";
  const hasAttr = attrsText.split(/\r?\n/).includes(NO_EOL_CONVERSION);
  const converting = cur.get("core.autocrlf") !== "false" || !hasAttr;
  const born = (await head(clone)) !== null;
  if (converting && born) await commitAll(clone, `${NAME}: memory from ${device}`);
  await set({ "core.autocrlf": "false", "core.safecrlf": "false" });
  if (!converting) return;
  if (!hasAttr) {
    mkdirSync(dirname(attrsFile), { recursive: true });
    writeFileSync(attrsFile, `${attrsText}${attrsText && !attrsText.endsWith("\n") ? "\n" : ""}${NO_EOL_CONVERSION}\n`);
  }
  if (!born) return;
  await must(clone, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "."]);
  await must(clone, ["reset", "-q", "--hard"]);
}

// Stamp each edit with its file mtime so an offline machine syncing later cannot beat a newer edit.
// Edits sharing a second share a commit, so a bulk import is one commit and edits at distinct times keep their own dates.
async function commitTimed(clone: string, editTimes: Map<string, number>, nowMs: number, msg: string): Promise<void> {
  const buckets = new Map<number, string[]>();
  for (const [rel, mtimeMs] of editTimes) {
    if (mtimeMs <= 0) continue;
    const authorSec = Math.floor(Math.min(mtimeMs, nowMs) / 1000);
    buckets.set(authorSec, [...(buckets.get(authorSec) ?? []), rel]);
  }
  for (const [authorSec, rels] of [...buckets].sort((a, b) => a[0] - b[0])) {
    for (let i = 0; i < rels.length; i += ADD_CHUNK) await must(clone, ["add", "--", ...rels.slice(i, i + ADD_CHUNK)]);
    const staged = await runGit(clone, ["diff", "--cached", "--quiet"]);
    if (staged.status === 0) continue;
    if (staged.status !== 1) throw failure(["diff"], staged);
    const r = await runGit(clone, ["commit", "-q", "--no-verify", "-m", msg], {
      configIdentity: true,
      env: { GIT_AUTHOR_DATE: `${authorSec} +0000` },
    });
    if (r.status !== 0) throw failure(["commit"], r);
  }
}

interface BlobSource {
  read(oid: string): Promise<Buffer | null>;
  close(): void;
}

// One `cat-file --batch` answers every blob an operation reads: an oid line goes in, and a header
// naming the type and size comes back followed by exactly that many bytes and a newline. A blob git
// does not have answers "missing", and a process that has exited answers nothing, so both read as null.
export function blobSource(clone: string): BlobSource {
  type Batch = ChildProcessByStdio<Writable, Readable, null>;
  let child: Batch | null = null;
  let dead = false;
  let buf: Buffer = Buffer.alloc(0);
  let owed = -1; // header mode while -1, else the body bytes still to come
  let oversize = false;
  let waiter: ((b: Buffer | null) => void) | null = null;
  let tail: Promise<unknown> = Promise.resolve();

  const settle = (b: Buffer | null) => {
    const w = waiter;
    waiter = null;
    w?.(b);
  };
  const stop = () => {
    dead = true;
    buf = Buffer.alloc(0);
    owed = -1;
    settle(null);
  };
  const drain = () => {
    while (waiter !== null) {
      if (owed < 0) {
        const end = buf.indexOf(10);
        if (end < 0) return;
        const size = / blob (\d+)$/.exec(buf.subarray(0, end).toString("latin1"));
        buf = buf.subarray(end + 1);
        if (size === null) {
          settle(null);
          continue;
        }
        owed = Number(size[1]);
        oversize = owed > MAX_BLOB_BYTES;
        continue;
      }
      if (buf.length < owed + 1) return;
      const body = oversize ? null : Buffer.from(buf.subarray(0, owed));
      buf = buf.subarray(owed + 1);
      owed = -1;
      oversize = false;
      settle(body);
    }
  };
  const start = (): boolean => {
    if (child !== null) return true;
    try {
      child = spawn(gitBin(), ["cat-file", "--batch"], { cwd: clone, env: gitEnv(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      dead = true;
      return false;
    }
    child.stdout.on("data", (chunk: Buffer) => {
      buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
      drain();
    });
    child.stdout.on("error", stop);
    child.stdin.on("error", stop);
    child.on("error", stop);
    child.on("close", stop);
    return true;
  };
  const ask = (oid: string) =>
    new Promise<Buffer | null>((resolve) => {
      if (dead || !start()) return resolve(null);
      waiter = resolve;
      owed = -1;
      try {
        child!.stdin.write(`${oid}\n`);
      } catch {
        stop();
      }
    });

  return {
    // One read at a time, so a reply cannot land in another read's frame.
    read: (oid) => {
      const next = tail.then(() => ask(oid));
      tail = next.catch(() => undefined);
      return next;
    },
    close: () => {
      const c = child;
      dead = true;
      child = null;
      settle(null);
      buf = Buffer.alloc(0);
      if (c === null) return;
      c.stdin.destroy();
      c.kill();
    },
  };
}

export function readGitBlob(clone: string, oid: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["cat-file", "blob", oid],
      { cwd: clone, encoding: "buffer", windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: gitEnv() },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

async function commitAll(clone: string, msg: string): Promise<void> {
  await must(clone, ["add", "-A"]);
  const staged = await runGit(clone, ["diff", "--cached", "--quiet"]);
  if (staged.status === 0) return;
  if (staged.status !== 1) throw failure(["diff"], staged);
  await must(clone, ["commit", "-q", "--no-verify", "-m", msg], true);
}

async function pointRemote(clone: string, name: string, url: string): Promise<void> {
  const cur = await runGit(clone, ["remote", "get-url", name]);
  if (cur.status !== 0) await must(clone, ["remote", "add", name, url]);
  else if (cur.stdout !== url) await must(clone, ["remote", "set-url", name, url]);
}

async function sshCommand(clone: string): Promise<string | null> {
  const r = await runGit(clone, ["config", "--get", "core.sshCommand"]);
  return r.status === 0 && r.stdout ? r.stdout : null;
}

const CHECKOUTS_TTL_MS = 5 * 60_000;
interface Checkouts {
  at: number;
  list: () => Promise<Checkout[]>;
  // search_roots checkouts plus checkouts recorded by session hooks, with all their linked worktrees
  all: () => Promise<Checkout[]>;
  keys: () => Promise<Map<string, string>>;
  // checkouts a session-hook sync recorded on this device, keyed like `keys`
  recorded: () => Promise<Map<string, string>>;
  worktreesByKey: () => Promise<Map<string, { mains: string[]; dirs: string[] }>>;
}
const checkouts = new Map<string, Checkouts>();

// One checkout scan serves file-store discovery and the locator; `fresh` is whether this pass rebuilt it.
function cachedCheckouts(device: Device, home: string, nowMs: number): { found: Checkouts; fresh: boolean } {
  const hit = checkouts.get(home);
  if (hit && nowMs - hit.at < CHECKOUTS_TTL_MS) return { found: hit, fresh: false };
  let list: Promise<Checkout[]> | undefined;
  let all: Promise<Checkout[]> | undefined;
  let keys: Promise<Map<string, string>> | undefined;
  let recorded: Promise<Map<string, string>> | undefined;
  let worktreesByKey: Promise<Map<string, { mains: string[]; dirs: string[] }>> | undefined;
  const keyed = async (paths: string[]) => {
    const out = new Map<string, string>();
    for (const p of paths) {
      const key = await projectKey(p, home).catch(() => null);
      if (key !== null && !out.has(key)) out.set(key, p);
    }
    return out;
  };
  const loadRecordedPaths = (): string[] => {
    try {
      return seenCheckouts(loadState()).map(([, p]) => p).filter((p) => existsSync(p));
    } catch {
      return [];
    }
  };
  const found: Checkouts = {
    at: nowMs,
    list: () => (list ??= discoverCheckouts(device).catch(() => [])),
    all: () => (all ??= (async () => {
      const merged: Checkout[] = [...(await found.list())];
      for (const p of loadRecordedPaths()) {
        if (merged.some((c) => samePath(c.path, p) || c.worktrees.some((w) => samePath(w, p)))) continue;
        const co = await checkoutAt(p).catch(() => null);
        if (co && !merged.some((c) => samePath(c.path, co.path))) merged.push(co);
      }
      return merged;
    })()),
    keys: () => (keys ??= (async () => keyed((await found.list()).map((c) => c.path)))()),
    recorded: () => (recorded ??= (async () => keyed(loadRecordedPaths()))()),
    worktreesByKey: () => (worktreesByKey ??= (async () => {
      const out = new Map<string, { mains: string[]; dirs: string[] }>();
      for (const c of await found.all()) {
        const key = await projectKey(c.path, home).catch(() => null);
        if (key === null) continue;
        const cur = out.get(key) ?? { mains: [], dirs: [] };
        if (!cur.mains.some((x) => samePath(x, c.path))) cur.mains.push(c.path);
        for (const d of c.worktrees.length ? c.worktrees : [c.path]) if (!cur.dirs.some((x) => samePath(x, d))) cur.dirs.push(d);
        out.set(key, cur);
      }
      return out;
    })()),
  };
  checkouts.set(home, found);
  return { found, fresh: true };
}

function locator(cfg: MemoryConfig, env: Env, home: string, { found, fresh }: ReturnType<typeof cachedCheckouts>) {
  const isHome = (key: string) => key === "home" || key.startsWith("home/");
  const usable = (root: string | null) => (root !== null && !isExcluded(root, cfg.excludePaths, env) ? root : null);
  const locate = async (_store: string, key: string): Promise<string | null> => {
    const parts = key.split("/");
    if (parts.includes("..")) return null;
    // render also uses checkouts that session hooks recorded, which search_roots may not cover
    if (parts[0] !== "home") return usable((await found.keys()).get(key) ?? (await found.recorded()).get(key) ?? null);
    const p = join(home, ...parts.slice(1));
    return usable(existsSync(p) ? p : null);
  };
  // A file store's folders for a key: home for "~", else the project's checkouts in search_roots and recorded ones,
  // with their worktrees when the store places worktrees.
  const locateCheckout = async (store: string, key: string): Promise<string[] | null> => {
    const placement = cfg.stores.find((s): s is FileStoreSpec => s.id === store && s.kind === "files")?.placement;
    if (placement?.from === "paths" && key === HOME_KEY) return [home];
    const byKey = (await found.worktreesByKey()).get(key);
    const worktrees = placement?.from === "checkouts" && placement.worktrees;
    const dirs = ((worktrees ? byKey?.dirs : byKey?.mains) ?? []).filter((d) => !isExcluded(d, cfg.excludePaths, env));
    return dirs.length ? dirs : null;
  };
  return { locate, locateCheckout, retryHeld: (key: string) => fresh || isHome(key) };
}

type Exchange =
  | { state: "ok"; pushed: number; resolved: string[]; fellBack: string[] }
  | { state: "offline" | "failed"; reason: string; resolved: string[]; fellBack: string[]; firstFetch: boolean }
  | { state: "stopped"; resolved: string[]; fellBack: string[] };

async function exchange(
  clone: string,
  remote: string,
  resolve: (c: ConflictInput) => ReturnType<typeof resolveConflict>,
  fallback: (c: ConflictInput) => string,
  indexes: Record<string, string | null>,
  beforePush?: () => Promise<void>,
  env?: Env,
  signal?: AbortSignal,
): Promise<Exchange> {
  const tracking = `refs/remotes/${remote}/main`;
  const resolved: string[] = [];
  const fellBack: string[] = [];
  const stop = (r: GitResult, rejected = false, firstFetch = false): Exchange => {
    const reason = r.stderr.trim() || `git exited ${r.status}`;
    return { state: !rejected && classifyRemote(reason) === "offline" ? "offline" : "failed", reason, resolved, fellBack, firstFetch };
  };
  let rejected: GitResult | null = null;
  for (let attempt = 0; attempt <= PUSH_RETRIES; attempt++) {
    if (signal?.aborted) return { state: "stopped", resolved, fellBack };
    const fetched = await network(clone, ["fetch", "-q", "--prune", remote], FETCH_TIMEOUT_MS, env, signal);
    if (signal?.aborted) return { state: "stopped", resolved, fellBack };
    if (fetched.status !== 0) return stop(fetched, false, attempt === 0);
    if ((await head(clone, tracking)) !== null) {
      if ((await head(clone)) === null) await must(clone, ["checkout", "-q", "-B", "main", tracking]);
      const merged = await mergeFetched(clone, tracking, resolve, fallback, indexes);
      resolved.push(...merged.resolved);
      fellBack.push(...merged.fellBack.filter(Boolean));
    }
    if ((await head(clone)) === null) return { state: "ok", pushed: 0, resolved, fellBack };
    const ahead = (await head(clone, tracking)) === null ? await count(clone, "HEAD") : await count(clone, `${tracking}..HEAD`);
    if (ahead === 0) return { state: "ok", pushed: 0, resolved, fellBack };
    await beforePush?.();
    const pushed = await network(clone, ["push", "-q", remote, "HEAD:refs/heads/main"], PUSH_TIMEOUT_MS, env);
    if (pushed.status === 0) return { state: "ok", pushed: ahead, resolved, fellBack };
    if (classifyRemote(pushed.stderr) !== "non_fast_forward") return stop(pushed);
    rejected = pushed;
  }
  return stop(rejected!, true);
}

async function pass(ready: MemoryReady, deps: MemorySyncDeps): Promise<Result> {
  const { device, repo: clone, cfg } = ready;
  const now = deps.now ?? deps.clock ?? (() => new Date());
  const env: Env = { ...(deps.env ?? process.env), ENPLACE_MEMORY_REPO: clone };
  const run: Runner = deps.run ?? runCommand;
  const self = device.device;
  const state = loadMemoryState();
  const changed: Change[] = [];
  const unchanged: Unchanged[] = [];
  const needsYou: NeedsYou[] = [];
  const fellBack: string[] = [];
  let resolved = 0;
  let pushed = 0;
  let pulled = 0;
  let oldHead: string | null = null;
  let failed: string | null = null;
  let offline = false;
  let onMirror = false;
  let checkpointBlocked = false;
  const storeErrors = new Map<string, string[]>();
  const unchecked = new Map<string, string>();
  const heldFiles = new Map<string, { store: string; reason: string }>();
  const skip = (id: string, error: string) => storeErrors.set(id, [...(storeErrors.get(id) ?? []), error]);
  const stoppedResult = () => result("no_change", { changedText: "Nothing.", unchanged: [note("memory_sync_stopped", "Memory sync stopped before its network exchange because the watcher is shutting down")] });
  // The batch starts on the first blob read and is killed with the pass, so a throw cannot leak it.
  const blobs = blobSource(clone);

  try {
    const paths = await clonePaths(clone);
    await clearStaleIndexLock(clone, paths);
    await recoverMerge(clone, paths);
    await identify(clone, self, paths);
    // Files a device wrote before one-segment keys move to them before anything reads the clone.
    const relayout = async (): Promise<boolean> => {
      if (normalizeLayout(clone, cfg.stores, state) === 0) return false;
      await commitAll(clone, `${NAME}: move files to one-segment keys`);
      return true;
    };
    await relayout();
    const home = env.HOME ?? env.USERPROFILE ?? homedir();
    let instructions = registeredInstructions(cfg.instructions, device.repo);
    const effectiveCfg: MemoryConfig = { ...cfg, instructions };
    const scan = cachedCheckouts(device, home, now().getTime());
    const found = await discover(effectiveCfg, state, env, now(), scan.found.all, scan.found.worktreesByKey);
    for (const s of found.skipped) if (!s.absent) skip(s.id, s.error);
    for (const u of found.unchecked) unchecked.set(u.folder, u.store);
    const absent = new Set(found.skipped.filter((s) => s.absent).map((s) => s.id));
    const specs = cfg.stores.filter((s) => s.enabled && !storeErrors.has(s.id) && !absent.has(s.id));

    oldHead = await head(clone);
    for (const [id, sha] of Object.entries(state.copiedHead)) {
      if ((await head(clone, sha)) !== null) continue;
      delete state.copiedHead[id];
      forgetManifest(state, cfg.stores.find((s) => s.id === id) ?? { id, kind: "folders" });
    }
    const collide = async (c: Collision): Promise<string | null> => {
      const spec = specs.find((s) => s.id === c.store);
      if (spec?.kind === "folders" && c.file === spec.index) {
        // Fact files copy in before the index, so the clone folder already lists every fact that should stay.
        return mergeIndex(c.native ?? "", c.clone, new Set(filesIn(at(clone, keyDir(c.store, c.key)))));
      }
      // A native delete never saw the clone's edit, so the edit stays.
      if (c.native === null) return c.clone;
      let theirsDevice = c.theirsDevice;
      let theirsTime = c.theirsTime !== undefined ? new Date(c.theirsTime).toISOString() : undefined;
      if (theirsDevice === undefined || theirsTime === undefined) {
        const last = await runGit(clone, ["log", "-1", "--format=%an|%aI", "--", clonePath(c.store, c.key, c.file)]);
        const cut = last.stdout.lastIndexOf("|");
        const known = last.status === 0 && cut > 0;
        theirsDevice ??= known ? last.stdout.slice(0, cut) : "unknown";
        // A clone file with no history is not newer than the native edit.
        theirsTime ??= known ? last.stdout.slice(cut + 1) : new Date(0).toISOString();
      }
      const input: ConflictInput = {
        store: c.store, key: c.key, file: c.file, base: c.base ?? null, ours: c.native, theirs: c.clone,
        oursDevice: self, theirsDevice,
        oursTime: new Date(c.nativeTime ?? now().getTime()).toISOString(),
        theirsTime,
      };
      const res = spec?.conflicts === "newer" ? NO_RESOLVER : await resolveConflict(input, cfg.resolver, run);
      if (res.kind === "merged") return res.text;
      const decision = decideFallback(input);
      if (decision.displaced !== null) {
        const rel = conflictPath(clone, c.store, c.key, c.file, decision.displaced.device, now());
        mkdirSync(dirname(at(clone, rel)), { recursive: true });
        writeFileSync(at(clone, rel), decision.displaced.content);
        fellBack.push(rel);
      }
      return decision.kept;
    };
    // One log read per clone path answers the three history questions copy in asks: when the path
    // last changed, whether a commit held a given blob, and which bytes a given version held.
    const histories = new Map<string, Promise<{ lastChanged: number | null; tokens: string[] }>>();
    const historyOf = (path: string) => {
      const hit = histories.get(path);
      if (hit !== undefined) return hit;
      const read = runGit(clone, ["log", "-m", "--format=%aI", "--raw", "--no-abbrev", "--no-renames", "--", path]).then((r) => {
        if (r.status !== 0) return { lastChanged: null, tokens: [] as string[] };
        // The newest commit's author date heads the output, and a path with no history has no output.
        const end = r.stdout.indexOf("\n");
        const at = Date.parse(end < 0 ? r.stdout : r.stdout.slice(0, end));
        return { lastChanged: Number.isNaN(at) ? null : at, tokens: r.stdout.split(/\s+/) };
      });
      histories.set(path, read);
      return read;
    };
    const lastChanged = async (path: string) => (await historyOf(path)).lastChanged;
    const hadVersion = async (path: string, data: Buffer) => {
      const id = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
      return (await historyOf(path)).tokens.includes(id);
    };
    const readVersion = async (path: string, targetSha256: string): Promise<Buffer | null> => {
      const seen = new Set<string>();
      for (const tok of (await historyOf(path)).tokens) {
        if (!/^[0-9a-f]{40}$/.test(tok) || /^0+$/.test(tok) || seen.has(tok)) continue;
        seen.add(tok);
        const buf = await blobs.read(tok);
        if (buf !== null && createHash("sha256").update(buf).digest("hex") === targetSha256) return buf;
      }
      return null;
    };
    const editTimes = new Map<string, number>();
    const onEditTime = (rel: string, mtimeMs: number) => editTimes.set(rel, mtimeMs);
    const links = new Set<string>();
    const copiedIn = new Set<string>();
    // ENPLACE_DELETE_SETTLE_MS shortens the pause for tests.
    const settleMs = Number(env.ENPLACE_DELETE_SETTLE_MS ?? DELETE_SETTLE_MS);
    const pause = () => new Promise<void>((r) => setTimeout(r, Number.isFinite(settleMs) && settleMs > 0 ? settleMs : 0));
    // One pause and one look at the manifest serve every store in the pass.
    let paused: Promise<void> | undefined;
    const settle = () => (paused ??= pause());
    const goneAtStart = missingFiles(state);
    for (const spec of specs) {
      try {
        const copied = await copyIn(clone, [spec], state, now(), self, collide, { lastChanged, hadVersion, readVersion, onEditTime }, settle, goneAtStart);
        for (const d of copied.deleted ?? []) {
          changed.push({ operation: "remove", item: d, summary: `Deleted ${displayPath(d)} on every device, since it is gone here; undo with ${NAME} memory restore ${quoteArg(displayPath(d))}` });
        }
        for (const p of [...copied.changed, ...copied.conflicts]) copiedIn.add(p);
        for (const l of copied.linked) links.add(l);
        for (const h of copied.held ?? []) heldFiles.set(h.file, h);
        fellBack.push(...copied.conflicts);
        for (const e of copied.emptied ?? []) {
          needsYou.push(needs("instruction_file_emptied", `${e.folders.join(", ")} lost ${e.file}, so ${NAME} kept it in the clone and wrote it back instead of deleting it from the other copies and devices; to delete it everywhere, run ${NAME} memory rm ${quoteArg(e.clonePath)}`, { agent: e.store, scope: e.folders[0] }));
        }
      } catch (e) {
        skip(spec.id, `copy in failed: ${message(e)}`);
      }
    }
    await commitTimed(clone, editTimes, now().getTime(), `${NAME}: memory from ${self}`);
    await commitAll(clone, `${NAME}: memory from ${self}`);
    // Copy in has moved the manifest and committed the clone, so persist the pair before the network exchange can be interrupted.
    try {
      const blocked = saveMemoryState(state);
      if (blocked) {
        needsYou.push(blocked);
        checkpointBlocked = true;
      }
    } catch {
      // the end-of-pass save reports a write failure
    }
    const localHead = await head(clone);

    await pointRemote(clone, "origin", centralUrl(cfg, self, env));
    const resolveWith = (input: ConflictInput) =>
      cfg.stores.some((s) => s.id === input.store && s.conflicts === "newer") ? Promise.resolve(NO_RESOLVER) : resolveConflict(input, cfg.resolver, run);
    const fallbackWith = (input: ConflictInput) => applyFallback(clone, input, self, now());
    const indexes = Object.fromEntries(cfg.stores.map((s) => [s.id, s.index ?? null]));
    const hubEnv = hubNetworkEnv(cfg, self, process.env, cfg.mirrorFallback ? await sshCommand(clone) : null);
    let ex = await exchange(clone, "origin", resolveWith, fallbackWith, indexes, deps.beforePush, hubEnv, deps.signal);
    if (ex.state === "stopped") return stoppedResult();
    // A move of pulled files is pushed in the same pass, so other devices take it over instead of making the same move and racing it.
    if ((await relayout()) && ex.state === "ok") {
      const first = ex;
      const again = await exchange(clone, "origin", resolveWith, fallbackWith, indexes, deps.beforePush, hubEnv, deps.signal);
      if (again.state === "stopped") return stoppedResult();
      if (again.state === "ok") {
        ex = { ...again, pushed: first.pushed + again.pushed, resolved: [...first.resolved, ...again.resolved], fellBack: [...first.fellBack, ...again.fellBack] };
      }
    }
    const tryMirror = cfg.mirrorFallback && cfg.mirror && cfg.central.kind === "device" && cfg.central.device !== self
      && ex.state === "offline" && ex.firstFetch && isHubUnreachable(ex.reason);
    let viaMirror: Exchange | null = null;
    if (tryMirror) {
      await pointRemote(clone, MIRROR_REMOTE, cfg.mirror!);
      const tracking = `refs/remotes/${MIRROR_REMOTE}/main`;
      const recent = state.usingMirror !== undefined && state.mirrorFetchedAt !== undefined
        && now().getTime() - Date.parse(state.mirrorFetchedAt) < cfg.mirrorFallback!.pollSeconds * 1000
        && (await head(clone, tracking)) !== null && (await count(clone, `${tracking}..HEAD`)) === 0;
      if (recent) onMirror = true;
      else {
        viaMirror = await exchange(clone, MIRROR_REMOTE, resolveWith, fallbackWith, indexes, deps.beforePush, undefined, deps.signal)
          .catch((e: unknown): Exchange => ({ state: "failed", reason: message(e), resolved: [], fellBack: [], firstFetch: false }));
        if (viaMirror.state === "stopped") return stoppedResult();
        onMirror = viaMirror.state === "ok";
      }
    }
    const used = viaMirror ?? ex;
    resolved = used.resolved.length;
    fellBack.push(...used.fellBack);
    const bare = centralUrl(cfg, self, env);
    const isHub = cfg.central.kind === "device" && cfg.central.device === self;
    const mirrorBackoff = (reason: string) => {
      const retry = state.mirrorRetry;
      const delayMs = retry ? Math.min(retry.delayMs * 2, MIRROR_RETRY_MAX_MS) : MIRROR_RETRY_MS;
      state.mirrorRetry = { at: new Date(now().getTime() + delayMs).toISOString(), delayMs };
      unchanged.push(note("memory_mirror_failed", `Could not mirror ${bare} (${remoteReasonLine(reason)}); the next try is at ${state.mirrorRetry.at}`));
    };
    let mirrorMerged = 0;
    const diverged = (url: string, reason: string) => {
      state.mirrorDiverged = { at: utc(now()), reason };
      state.mirrorRetry = { at: new Date(now().getTime() + MIRROR_RETRY_MS).toISOString(), delayMs: MIRROR_RETRY_MS };
      needsYou.push(needs("memory_mirror_diverged", mirrorDivergedAction(url, bare, reason)));
    };
    const reconcileMirror = async (url: string, pollSeconds: number): Promise<void> => {
      const mirrorMain = `refs/remotes/${MIRROR_REMOTE}/main`;
      const retry = state.mirrorRetry;
      if (retry && now().getTime() < Date.parse(retry.at)) {
        if (state.mirrorDiverged) needsYou.push(needs("memory_mirror_diverged", mirrorDivergedAction(url, bare, state.mirrorDiverged.reason)));
        else unchanged.push(note("memory_mirror_failed", `Could not mirror ${bare} on the last try; the next try is at ${retry.at}`));
        return;
      }
      const fetchedAt = state.mirrorFetchedAt;
      const due = fetchedAt === undefined || now().getTime() - Date.parse(fetchedAt) >= pollSeconds * 1000
        || (await head(bare, "refs/heads/main")) !== state.mirroredHead;
      if (!due) return;
      let rejected = "";
      for (let attempt = 0; attempt <= PUSH_RETRIES; attempt++) {
        await pointRemote(clone, MIRROR_REMOTE, url);
        const fetched = await network(clone, ["fetch", "-q", "--prune", MIRROR_REMOTE], MIRROR_TIMEOUT_MS, undefined, deps.signal);
        if (deps.signal?.aborted) return;
        if (fetched.status !== 0) return mirrorBackoff(fetched.stderr.trim() || `git exited ${fetched.status}`);
        state.mirrorFetchedAt = utc(now());
        const theirs = await head(clone, mirrorMain);
        if (theirs !== null && (await head(clone)) !== null && (await runGit(clone, ["merge-base", "--is-ancestor", theirs, "HEAD"])).status !== 0) {
          if ((await runGit(clone, ["merge-base", "HEAD", mirrorMain])).status === 1) return diverged(url, "it shares no history with the hub");
          const commits = await count(clone, `HEAD..${mirrorMain}`, "--no-merges");
          let m: Awaited<ReturnType<typeof mergeFetched>>;
          try {
            m = await mergeFetched(clone, mirrorMain, resolveWith, fallbackWith, indexes);
          } catch (e) {
            await recoverMerge(clone, paths).catch(() => undefined);
            return mirrorBackoff(message(e));
          }
          delete state.mirrorDiverged;
          mirrorMerged += commits;
          resolved += m.resolved.length;
          fellBack.push(...m.fellBack.filter(Boolean));
          const again = await exchange(clone, "origin", resolveWith, fallbackWith, indexes, undefined, hubEnv, deps.signal);
          resolved += again.resolved.length;
          fellBack.push(...again.fellBack);
          if (again.state === "stopped") return;
          if (again.state !== "ok") return mirrorBackoff(again.reason);
          pushed += again.pushed;
        } else delete state.mirrorDiverged;
        const bareMain = await head(bare, "refs/heads/main");
        if (bareMain === null) return;
        if (bareMain === theirs) {
          state.mirroredHead = bareMain;
          delete state.mirrorRetry;
          return;
        }
        await deps.beforeMirrorPush?.();
        const r = await network(bare, ["push", "-q", url, "refs/heads/main:refs/heads/main"], MIRROR_TIMEOUT_MS);
        if (r.status === 0) {
          state.mirroredHead = bareMain;
          delete state.mirrorRetry;
          return;
        }
        if (classifyRemote(r.stderr) !== "non_fast_forward") return mirrorBackoff(r.stderr.trim() || `git exited ${r.status}`);
        rejected = r.stderr.trim();
      }
      mirrorBackoff(rejected);
    };
    if (ex.state === "ok" && isHub && cfg.mirror && cfg.mirrorFallback) {
      await reconcileMirror(cfg.mirror, cfg.mirrorFallback.pollSeconds).catch(async (e: unknown) => {
        await recoverMerge(clone, paths).catch(() => undefined);
        mirrorBackoff(message(e));
      });
      if (mirrorMerged) unchanged.push(note("memory_mirror_merged", `Merged ${mirrorMerged} memory commit${mirrorMerged === 1 ? "" : "s"} from the mirror ${redactUrl(cfg.mirror)}`));
    }
    const newHead = await head(clone);
    if (newHead !== null && newHead !== localHead) {
      pulled = await count(clone, localHead ? `${localHead}..HEAD` : "HEAD", "--no-merges");
      // Pick up [instructions.*] added or changed in memory.toml by another device in this same pass.
      try {
        const latest = registeredInstructions(loadMemoryConfig(clone).instructions, device.repo);
        if (JSON.stringify(latest) !== JSON.stringify(instructions)) {
          instructions = latest;
          const fileSpecs = specs.filter((s) => s.kind === "files");
          if (fileSpecs.length) {
            const refreshed = await discover({ ...cfg, stores: fileSpecs, instructions }, state, env, now(), scan.found.all, scan.found.worktreesByKey);
            for (const u of refreshed.unchecked) unchecked.set(u.folder, u.store);
          }
        }
      } catch {
        // an invalid pulled memory.toml keeps the pre-exchange instruction map for this pass
      }
    }
    const ts = utc(now());
    if (ex.state === "ok") {
      pushed += ex.pushed;
      state.lastSync.pull = ts;
      state.lastSync.push = ts;
      for (const s of specs) state.lastSync.byStore[s.id] = ts;
      delete state.usingMirror;
    } else if (onMirror) {
      if (viaMirror?.state === "ok") {
        pushed += viaMirror.pushed;
        state.usingMirror ??= { since: ts };
        state.mirrorFetchedAt = ts;
        state.lastSync.pull = ts;
        state.lastSync.push = ts;
        for (const s of specs) state.lastSync.byStore[s.id] = ts;
      }
      const hub = cfg.central.kind === "device" ? cfg.central.device : "";
      unchanged.push(note("memory_using_mirror", `The hub ${hub} could not be reached (${remoteReasonLine(ex.reason)}); memory synced through the mirror ${redactUrl(cfg.mirror!)} instead, and the next sync tries the hub first`));
    } else if (ex.state === "offline") {
      offline = true;
      unchanged.push(note("memory_central_unreachable", `The central memory store could not be reached (${remoteReasonLine(ex.reason)}); local memory commits stay in ${clone} and the next sync retries`));
      if (viaMirror && viaMirror.state !== "ok") {
        unchanged.push(note("memory_mirror_unreachable", `The mirror ${redactUrl(cfg.mirror!)} could not be used either (${remoteReasonLine(viaMirror.reason)}); local memory commits stay in ${clone} and the next sync retries`));
      }
    } else {
      failed = `could not exchange memory with the central store (${remoteReasonLine(ex.reason)})`;
    }
    if (!onMirror) delete state.usingMirror;

    if (localHead !== null && newHead !== null && newHead !== localHead) {
      const arrived = (await must(clone, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", localHead, newHead, "--", DELETED])).stdout.split("\0").filter(Boolean);
      for (const rec of arrived) {
        const d = readDeletion(clone, rec);
        if (d === null || d.device === self) continue;
        changed.push({ operation: "remove", item: d.path, summary: `${d.device} deleted ${displayPath(d.path)} on every device; undo with ${NAME} memory restore ${quoteArg(displayPath(d.path))}` });
      }
    }

    const diffs = new Map<string, Promise<string[]>>();
    const changedSince = (base: string) => {
      if (newHead === null) return Promise.resolve([]);
      if (!diffs.has(base)) diffs.set(base, must(clone, ["diff", "--name-only", "--no-renames", "-z", base, newHead]).then((r) => r.stdout.split("\0")));
      return diffs.get(base)!;
    };
    const { locate, locateCheckout, retryHeld } = locator(cfg, env, home, scan);
    const out = { written: [] as string[], skipped: [] as string[], held: [] as string[], failed: [] as string[] };
    const stuck: NeedsYou[] = [];
    for (const spec of specs) {
      try {
        const base = state.copiedHead[spec.id] ?? EMPTY_TREE;
        const pending = state.pendingCopyOut?.[spec.id] ?? [];
        const paths = spec.kind === "files"
          ? [...copiedIn].filter((p) => p.startsWith(`${spec.id}/`))
          : [...new Set([...(await changedSince(base)), ...copiedIn, ...pending])].filter((p) => p.startsWith(`${spec.id}/`));
        const r = spec.kind === "files"
          ? await copyOut(clone, paths, [spec], state, env, locateCheckout, retryHeld, fileHooks(spec, env, (f) => unchecked.set(f, spec.id), instructions, claimedRoots(cfg.stores, env)))
          : await copyOut(clone, paths, [spec], state, env, locate, retryHeld);
        out.written.push(...r.written);
        out.skipped.push(...r.skipped);
        out.held.push(...r.held);
        for (const l of r.linked) links.add(l);
        for (const m of r.mismatched) {
          stuck.push(needs("memory_key_mismatch", `Memory folder ${m.folder} syncs under key ${m.other} on this device and under key ${m.key} on another; give the project the same git remote (or none) on every device so both use one key, then run ${NAME} memory sync`, { agent: spec.id, scope: m.folder }));
        }
        const prior = state.copyOutFailures[spec.id] ?? {};
        const counts: Record<string, number> = {};
        for (const { file, error } of r.failed) {
          counts[file] = (prior[file] ?? 0) + 1;
          if (counts[file] < REPORT_COPY_OUT_FAILURES_AFTER) out.failed.push(file);
          else stuck.push(needs("memory_copy_out_failed", `Memory file ${file} could not be written on ${counts[file]} syncs in a row (${error}); make it writable or close what holds it, then run ${NAME} memory sync`, { agent: spec.id, scope: file }));
        }
        if (r.failed.length) {
          state.copyOutFailures[spec.id] = counts;
          if (spec.kind === "folders" && paths.length) {
            state.pendingCopyOut ??= {};
            state.pendingCopyOut[spec.id] = paths;
          }
        } else {
          delete state.copyOutFailures[spec.id];
          if (spec.kind === "folders" && r.skipped.length && paths.length) {
            state.pendingCopyOut ??= {};
            state.pendingCopyOut[spec.id] = paths;
          } else {
            if (state.pendingCopyOut) {
              delete state.pendingCopyOut[spec.id];
              if (Object.keys(state.pendingCopyOut).length === 0) delete state.pendingCopyOut;
            }
            if (newHead !== null) state.copiedHead[spec.id] = newHead;
          }
        }
      } catch (e) {
        skip(spec.id, `copy out failed: ${message(e)}`);
      }
    }
    if (out.written.length) changed.push({ operation: "copy_out", item: "memory", summary: `Wrote ${out.written.length} memory file${out.written.length === 1 ? "" : "s"} to native folders` });
    if (out.skipped.length) unchanged.push(note("memory_native_edited", `Native memory files changed during the sync and were left for the next sync: ${out.skipped.join(", ")}`, out.skipped));
    needsYou.push(...stuck);
    if (out.failed.length) unchanged.push(note("memory_copy_out_failed", `Could not write these native memory files; the next sync retries: ${out.failed.join(", ")}`, out.failed));
    for (const [folder, store] of unchecked) {
      needsYou.push(needs("memory_tracked_check_failed", `Could not check which synced files git tracks in ${folder}, so they were left alone; fix the checkout, then run ${NAME} memory sync`, { agent: store, scope: folder }));
    }
    for (const [file, { store, reason }] of heldFiles) {
      needsYou.push(needs("memory_file_held", `${file} did not sync because ${reason}; edit it or move it out of the synced path, then run ${NAME} memory sync`, { agent: store, scope: file }));
    }
    if (links.size) unchanged.push(note("memory_symlink_skipped", `Symlinks in memory folders or the clone were skipped: ${[...links].join(", ")}`, [...links]));
    if (out.held.length) unchanged.push(note("memory_held", `Memory for projects not on this device stays in the clone: ${out.held.join(", ")}`, out.held));
    if (pushed) changed.push({ operation: "push", item: "memory", summary: `Pushed ${pushed} memory commit${pushed === 1 ? "" : "s"} to ${viaMirror?.state === "ok" ? "the mirror" : "the central store"}` });
    const fileStoreIds = new Set<string>(cfg.stores.filter((s) => s.kind === "files").map((s) => s.id));
    const instrConflicts = fellBack.filter((p) => fileStoreIds.has(p.split("/")[1] ?? ""));
    const memoryConflicts = fellBack.filter((p) => !fileStoreIds.has(p.split("/")[1] ?? ""));
    if (instrConflicts.length) {
      needsYou.push(needs("instruction_conflict", `Conflicting edits to instruction or synced files could not be merged; kept the newer edit and saved the other version at ${instrConflicts.join(", ")}. Review each with ${NAME} memory conflicts show <path>, then run ${NAME} memory conflicts resolve <path> --keep live|copy|--from <file>`));
    }
    if (memoryConflicts.length) {
      needsYou.push(needs("memory_conflict_copy", `Conflicting memory edits could not be merged; kept the newer edit and saved the other version at ${memoryConflicts.join(", ")}. Review each with ${NAME} memory conflicts show <path>, then run ${NAME} memory conflicts resolve <path> --keep live|copy|--from <file>`));
    }

    if (ex.state === "ok" && isHub && cfg.mirror && !cfg.mirrorFallback) {
      const main = await head(bare, "refs/heads/main");
      const retry = state.mirrorRetry;
      if (main !== null && main !== state.mirroredHead) {
        if (retry && now().getTime() < Date.parse(retry.at)) {
          unchanged.push(note("memory_mirror_failed", `Could not mirror ${bare} on the last try; the next try is at ${retry.at}`));
        } else {
          const r = await network(bare, ["push", "-q", "--mirror", cfg.mirror], MIRROR_TIMEOUT_MS);
          if (r.status === 0) {
            state.mirroredHead = main;
            delete state.mirrorRetry;
          } else mirrorBackoff(r.stderr);
        }
      }
    }
  } catch (e) {
    failed = message(e);
  } finally {
    blobs.close();
  }

  try {
    const blocked = saveMemoryState(state);
    if (blocked && !checkpointBlocked) needsYou.push(blocked);
  } catch (e) {
    failed ??= `could not save ${state.file} (${message(e)})`;
  }
  for (const [id, errors] of storeErrors) {
    needsYou.push(needs("memory_store_skipped", `Memory store ${id} was skipped (${errors.join("; ")}); fix it, then run ${NAME} memory sync`, { agent: id }));
  }
  if (failed) needsYou.push(needs("memory_sync_failed", `Memory sync failed: ${failed}; fix it, then run ${NAME} memory sync`));

  if (pushed || pulled || resolved || fellBack.length || failed) {
    const event: JournalEvent & { pushed: number; pulled: number; resolved: number; fellBack: number } = {
      timestamp: utc(now()), event: "memory_sync", item: "memory", agent: "all", scope: `device:${self}`, layer: "memory",
      before: oldHead ?? "", after: (await head(clone).catch(() => null)) ?? "",
      reason_code: failed ? "memory_sync_failed" : offline ? "memory_central_unreachable" : onMirror ? "memory_using_mirror" : null,
      pushed, pulled, resolved, fellBack: fellBack.length,
    };
    const blocked = appendJournal([event]);
    if (blocked) needsYou.push(blocked);
  }

  return result(changed.length ? "applied" : "no_change", {
    changed, unchanged, needsYou,
    effectNote: "Memory files only. No agent config changed.",
    ...(changed.length ? {} : { changedText: "Nothing." }),
    next: failed ? [`Run ${NAME} memory sync again once fixed`] : [],
  });
}

export async function memorySync(deps: MemorySyncDeps = {}): Promise<Result> {
  if (deps.signal?.aborted) return result("no_change", { changedText: "Nothing.", unchanged: [note("memory_sync_stopped", "Memory sync did not start because the watcher is shutting down")] });
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const r = await withLock(() => pass(ready, deps), { name: "memory.lock" }).catch((e: unknown) =>
    result("no_change", { changedText: "Nothing.", needsYou: [needs("memory_sync_failed", `Memory sync failed: ${message(e)}; fix it, then run ${NAME} memory sync`)] }));
  if (r === "busy") return skippedResult("memory_sync_busy", "memory sync", lockHolderPid({ name: "memory.lock" }));
  return r;
}
