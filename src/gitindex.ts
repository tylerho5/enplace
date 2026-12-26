import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { runGit } from "./git.js";
import { NAME } from "./name.js";

export interface IndexEntry {
  tag: string;
  mode: string;
  blob: string;
  stage: number;
}

// A worktree's index as `git ls-files -s -v` lists it: each path's first stage, and every folder that holds a path.
export interface IndexView {
  top: string;
  entries: Map<string, IndexEntry>;
  dirs: Set<string>;
}

// A view seen from a folder inside its worktree; `prefix` is that folder relative to the top.
export interface IndexAt {
  view: IndexView;
  prefix: string;
}

const MAX_LISTING = 16 * 1024 * 1024;
const POOL = 16;
const SUBMODULE = "160000";

export function repoAbove(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

function gitDirOf(top: string): string | null {
  try {
    const dotGit = join(top, ".git");
    if (!statSync(dotGit).isFile()) return dotGit;
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
    return m ? resolve(top, m[1]!.trim()) : null;
  } catch {
    return null;
  }
}

const formatStamp = (s: { dev: bigint; ino: bigint; ctimeNs: bigint; mtimeNs: bigint; size: bigint }) =>
  `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`;

// git replaces the index by renaming a new file over it, so the inode tells two writes in one clock tick apart.
function stampOf(file: string): string | null {
  try {
    return formatStamp(statSync(file, { bigint: true }));
  } catch {
    return null;
  }
}

export const indexStamp = (top: string): string | null => {
  const gitDir = gitDirOf(top);
  return gitDir === null ? null : stampOf(join(gitDir, "index"));
};

const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

interface Located {
  top: string;
  prefix: string;
  index: string;
}

const isGitDir = (d: string) => existsSync(join(d, "HEAD")) && (existsSync(join(d, "objects")) || existsSync(join(d, "commondir")));

// The worktree git finds from dir. git walks up from the physical folder, so a path through a link gets no view,
// and from inside a git dir (.git/hooks) git reads pathspecs from the top, so that gets none either.
function locate(dir: string): Located | null {
  let real: string;
  try {
    real = realpathSync.native(dir);
  } catch {
    return null;
  }
  if (!samePath(real, resolve(dir))) return null;
  let top = real;
  while (!existsSync(join(top, ".git"))) {
    if (isGitDir(top) || dirname(top) === top) return null;
    top = dirname(top);
  }
  const gitDir = gitDirOf(top);
  if (gitDir === null || !existsSync(join(gitDir, "HEAD"))) return null;
  return { top, prefix: relative(top, real).split(sep).join("/"), index: join(gitDir, "index") };
}

function minIndexEntries(file: string, stamp: string): number | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    if (formatStamp(fstatSync(fd, { bigint: true })) !== stamp) return null;
    const head = Buffer.allocUnsafe(12);
    if (readSync(fd, head, 0, 12, 0) < 12) return null;
    if (head.toString("ascii", 0, 4) !== "DIRC") return null;
    const version = head.readUInt32BE(4);
    return version >= 2 && version <= 4 ? head.readUInt32BE(8) : 0;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parse(top: string, stdout: string, minRecords = 0): IndexView | null {
  const view: IndexView = { top, entries: new Map(), dirs: new Set() };
  let records = 0;
  if (stdout.length > 0) {
    if (!stdout.endsWith("\0")) return null;
    for (const rec of stdout.slice(0, -1).split("\0")) {
      const m = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(rec);
      if (!m) return null;
      records++;
      const path = m[5]!;
      if (view.entries.has(path)) continue;
      view.entries.set(path, { tag: m[1]!, mode: m[2]!, blob: m[3]!, stage: Number(m[4]) });
      for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) view.dirs.add(path.slice(0, i));
    }
  }
  return records < minRecords ? null : view;
}

const views = new Map<string, { stamp: string; view: IndexView | null }>();
const loading = new Map<string, Promise<IndexView | null>>();
const blobs = new Map<string, string>();
let saveSeq = 0;

export const indexCacheDir = () => join(homedir(), ".cache", NAME, "indexes");

function readListing(file: string, header: string, maxBuffer: number): string | null {
  try {
    const text = gunzipSync(readFileSync(file), { maxOutputLength: header.length + maxBuffer }).toString("utf8");
    return text.startsWith(header) ? text.slice(header.length) : null;
  } catch {
    return null;
  }
}

function trySaveListing(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${++saveSeq}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, gzipSync(text, { level: 1 }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }
}

async function load(at: Located, stamp: string, maxBuffer: number, save: boolean): Promise<IndexView | null> {
  const min = minIndexEntries(at.index, stamp);
  if (min === null) return null;
  const file = join(indexCacheDir(), createHash("sha256").update(at.index).digest("hex"));
  const header = stamp + "\n";
  const saved = readListing(file, header, maxBuffer);
  const cached = saved === null ? null : parse(at.top, saved, min);
  if (cached) return cached;
  const r = await runGit(at.top, ["ls-files", "-s", "-v", "-z"], { maxBuffer, raw: true }).catch(() => null);
  if (r?.status !== 0) return null;
  const view = parse(at.top, r.stdout, min);
  if (save && view && stampOf(at.index) === stamp) trySaveListing(file, header + r.stdout);
  return view;
}

const seen = (view: IndexView | null, at: Located): IndexAt | null => (view ? { view, prefix: at.prefix } : null);

// git reads a missing index as an empty one, so a repo where nothing was ever added tracks nothing.
const unindexed = (at: Located): IndexAt | null => (existsSync(at.index) ? null : { view: { top: at.top, entries: new Map(), dirs: new Set() }, prefix: at.prefix });

// null when there is no worktree, git fails, or the listing is over the size cap; callers then ask git directly.
export async function indexView(dir: string, opts: { maxBytes?: number; save?: boolean } = {}): Promise<IndexAt | null> {
  const at = locate(dir);
  if (!at) return null;
  const stamp = stampOf(at.index);
  if (stamp === null) return unindexed(at);
  const hit = views.get(at.top);
  if (hit?.stamp === stamp) return seen(hit.view, at);
  const id = `${at.top}\0${stamp}`;
  let pending = loading.get(id);
  if (!pending) {
    pending = load(at, stamp, opts.maxBytes ?? MAX_LISTING, opts.save ?? false).then((view) => {
      views.set(at.top, { stamp, view });
      return view;
    }).finally(() => loading.delete(id));
    loading.set(id, pending);
  }
  return seen(await pending, at);
}

// The loaded view, if the index has not changed since; never starts git.
export function peekIndexView(dir: string): IndexAt | null {
  const at = locate(dir);
  if (!at) return null;
  const stamp = stampOf(at.index);
  if (stamp === null) return unindexed(at);
  const hit = views.get(at.top);
  return hit?.stamp === stamp ? seen(hit.view, at) : null;
}

export async function warmIndexViews(dirs: string[], opts: { save?: boolean } = {}): Promise<void> {
  const queue = [...new Set(dirs)];
  const next = async () => {
    for (let d = queue.shift(); d !== undefined; d = queue.shift()) await indexView(d, opts);
  };
  await Promise.all(Array.from({ length: Math.min(POOL, queue.length) }, next));
}

export function clearIndexViews(): void {
  views.clear();
  blobs.clear();
}

const GLOB = /[*?[\\]/;

// The index path a pathspec relative to the view's folder names, or null where git may read it another way:
// glob characters or magic when `glob`, `.` or `..` segments, or a path below a file or submodule entry.
export function indexKey({ view, prefix }: IndexAt, rel: string, glob = false): string | null {
  if (!rel || isAbsolute(rel)) return null;
  if (process.platform === "win32" ? rel.includes(":") : glob && (rel.startsWith(":") || GLOB.test(rel))) return null;
  const parts = rel.split(process.platform === "win32" ? /[\\/]/ : "/");
  if (parts.some((p) => !p || p === "." || p === ".." || (glob && GLOB.test(p)))) return null;
  const key = prefix ? `${prefix}/${parts.join("/")}` : parts.join("/");
  for (let i = key.indexOf("/"); i > 0; i = key.indexOf("/", i + 1)) if (view.entries.has(key.slice(0, i))) return null;
  return key;
}

// Whether `git ls-files -- <key>` lists anything: the path itself or a file under it.
export const tracks = (view: IndexView, key: string) => view.entries.has(key) || view.dirs.has(key);

// The paths `git ls-files -- <key>` prints from the view's folder, one per path.
export function listed({ view, prefix }: IndexAt, key: string): string[] {
  const cut = prefix ? prefix.length + 1 : 0;
  return [...view.entries.keys()].filter((p) => p === key || p.startsWith(`${key}/`)).map((p) => p.slice(cut));
}

// What `git show :<path>` prints from dir: the blob at stage 0, null where git would fail, undefined when the view cannot tell.
export async function indexedText(dir: string, path: string): Promise<string | null | undefined> {
  const at = await indexView(dir);
  const key = at && indexKey({ view: at.view, prefix: "" }, path);
  if (!at || key === null) return undefined;
  const e = at.view.entries.get(key);
  if (!e) return at.view.dirs.has(key) ? undefined : null;
  return e.stage === 0 && e.mode !== SUBMODULE ? blobText(dir, e.blob) : undefined;
}

// The same blob sits in most worktrees of a repo, so its text is read once.
export async function blobText(dir: string, sha: string): Promise<string | null> {
  const hit = blobs.get(sha);
  if (hit !== undefined) return hit;
  const r = await runGit(dir, ["cat-file", "blob", sha]).catch(() => null);
  if (r?.status !== 0) return null;
  blobs.set(sha, r.stdout);
  return r.stdout;
}
