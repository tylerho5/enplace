import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CodexRegionError, releaseCodexRegion } from "./agents/codex.js";
import { FormatError } from "./agents/mcpserver.js";
import { editFile } from "./fsedit.js";
import { runGit, type GitResult } from "./git.js";
import { indexKey, indexView } from "./gitindex.js";
import { appendJournal, readJournal, utc } from "./journal.js";
import { setMember } from "./jsonedit.js";
import { localEdits, replay, shownPath, supported, type Conflict, type LocalEdit, type Owned } from "./localedit.js";
import { NAME } from "./name.js";
import type { NeedsYou, Unchanged } from "./output.js";
import { saveState, type State } from "./state.js";

// An overlay is an edit enplace made to a tracked file, hidden from git with `update-index --skip-worktree`.
// `base` is the index blob the edit was made on; `wrote` the sha256 of the bytes enplace last wrote.
export interface Overlay {
  worktree: string;
  rel: string;
  base: string;
  wrote: string;
  parked?: { head: string; why: "upstream" | "manual" };
  // Set on a file whose skip-worktree flag you set and handed over with `take-over`: your edits to the committed file.
  yours?: { edits: LocalEdit[] };
}

export type Gate =
  | { kind: "plain" }
  | { kind: "overlay"; worktree: string; rel: string; base: string }
  | { kind: "parked"; why: "upstream" | "manual" }
  | { kind: "skip" }
  | { kind: "refused"; needsYou: NeedsYou };

export interface OverlayReport {
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

const PREFIX = "overlay:";
const key = (file: string) => `${PREFIX}${file}`;

export function readOverlay(state: State, file: string): Overlay | null {
  try {
    const v = JSON.parse(state.keys[key(file)] ?? "null") as Overlay | null;
    return v && typeof v.worktree === "string" && typeof v.rel === "string" ? v : null;
  } catch {
    return null;
  }
}

const putOverlay = (state: State, file: string, o: Overlay | null) => {
  if (o) state.keys[key(file)] = JSON.stringify(o);
  else delete state.keys[key(file)];
};

export const overlayFiles = (state: State): string[] =>
  Object.keys(state.keys).filter((k) => k.startsWith(PREFIX)).map((k) => k.slice(PREFIX.length)).sort();

// Every per-entry record enplace keeps for one file; the overlay lasts while any of them does.
const MCP_KINDS = ["json", "codex"];
const entryKeys = (state: State, file: string) => ({
  keys: Object.keys(state.keys).filter((k) => (k.startsWith(`override:${file}:`) && !k.endsWith(":hand")) || k === `pluginwrote:${file}` || MCP_KINDS.some((m) => k === `mcphide:${m}:${file}` || k === `mcpoff:${m}:${file}`)),
  hashes: Object.keys(state.hashes).filter((k) => k.startsWith(`codex:${file}:`) || MCP_KINDS.some((m) => k.startsWith(`mcp:${m}:${file}#`) || k === `mcpstamp:${m}:${file}`)),
});

export function ownedIn(state: State, file: string): boolean {
  const { keys, hashes } = entryKeys(state, file);
  return keys.length > 0 || hashes.length > 0;
}

// What enplace owns in a file, as items, for status and park.
export function ownedItems(state: State, file: string): string[] {
  const items = new Set<string>();
  for (const k of entryKeys(state, file).keys) {
    if (k.endsWith(":on")) continue;
    let v: unknown;
    try {
      v = JSON.parse(state.keys[k]!);
    } catch {
      continue;
    }
    if (k.startsWith("pluginwrote:")) for (const id of Object.keys(v as object)) items.add(`plugin:${id.split("@")[0]}`);
    else if (Array.isArray(v)) {
      const mcp = /^mcp(hide|off):/.test(k) || k.endsWith(":disabledMcpjsonServers");
      for (const e of v) items.add(`${mcp ? "mcp" : "skill"}:${String(e).replace(/^!/, "")}`);
    }
  }
  for (const k of entryKeys(state, file).hashes) {
    const m = /^mcp:[^:]+:.*?#(.+)$/.exec(k);
    if (m) items.add(`mcp:${m[1]}`);
  }
  return [...items].sort();
}

// The file now holds the repo's version: the per-entry records describe edits that are gone.
function dropEntries(state: State, file: string) {
  const { keys, hashes } = entryKeys(state, file);
  for (const k of keys) delete state.keys[k];
  for (const k of hashes) delete state.hashes[k];
}

// Forgets a file enplace let go of. The record stays while git still holds the flag or cannot say, so the next sync tries again.
async function forget(state: State, file: string, rec: Overlay): Promise<boolean> {
  const e = await indexEntry(rec.worktree, rec.rel);
  if (e === undefined || e?.flag) return false;
  putOverlay(state, file, null);
  return true;
}

const relOf = (wt: string, file: string) => relative(wt, file).split(sep).join("/");
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const git = (wt: string, args: string[]): Promise<GitResult | null> => runGit(wt, args).catch(() => null);
const out = async (wt: string, args: string[]) => {
  const r = await git(wt, args);
  return r?.status === 0 ? r.stdout : null;
};

function rawHash(file: string): string | null {
  try {
    return sha256(readFileSync(file));
  } catch {
    return null;
  }
}

interface IndexEntry {
  flag: boolean;
  blob: string;
  stage: number;
}

// undefined when git could not answer, null when the path is not in the index.
async function indexEntry(wt: string, rel: string): Promise<IndexEntry | null | undefined> {
  const at = await indexView(wt);
  const key = at && indexKey(at, rel);
  if (at && key !== null) {
    const e = at.view.entries.get(key);
    if (e) return { flag: e.tag.toUpperCase() === "S", blob: e.blob, stage: e.stage };
    if (!at.view.dirs.has(key)) return null;
  }
  const r = await git(wt, ["--literal-pathspecs", "ls-files", "-s", "-v", "-z", "--", rel]);
  if (r?.status !== 0) return undefined;
  const m = /^(\S) \d+ ([0-9a-f]+) (\d)\t/.exec(r.stdout.split("\0")[0] ?? "");
  return m ? { flag: m[1]!.toUpperCase() === "S", blob: m[2]!, stage: Number(m[3]) } : null;
}

// The blob git would store for the file now, through its filters, so autocrlf does not read as a change.
const contentBlob = (wt: string, rel: string) => out(wt, ["hash-object", "--", rel]);
const blobAt = (wt: string, rev: string, rel: string) => out(wt, ["rev-parse", "--verify", "-q", `${rev}:${rel}`]);
const flag = (wt: string, rel: string, on: boolean) => git(wt, ["update-index", on ? "--skip-worktree" : "--no-skip-worktree", "--", rel]);
const restore = (wt: string, rel: string) => git(wt, ["checkout-index", "-f", "--", rel]);
// The committed file as a checkout writes it, line endings included.
const committedText = async (wt: string, rel: string): Promise<string | null> => {
  const r = await runGit(wt, ["cat-file", "--filters", `:${rel}`], { raw: true }).catch(() => null);
  return r?.status === 0 ? r.stdout : null;
};
const readText = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// The entries enplace writes in a file, from what the renderers record in state, as localedit addresses them.
function ownedEntries(state: State, file: string): Owned[] {
  const servers = /\.toml$/i.test(file) ? "mcp_servers" : "mcpServers";
  const names = (k: string): string[] => {
    try {
      const v = JSON.parse(state.keys[k] ?? "[]") as unknown;
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  };
  const out: Owned[] = [];
  const prefix = `override:${file}:`;
  for (const k of Object.keys(state.keys)) {
    if (k.startsWith(prefix) && !k.endsWith(":on")) for (const e of names(k)) out.push({ at: [k.slice(prefix.length)], entry: e });
    // A repo server turned off in place: JSON gets its `disabled` member, a Codex table its `enabled` line.
    for (const m of MCP_KINDS) {
      if (k === `mcpoff:${m}:${file}`) for (const n of names(k)) out.push(servers === "mcpServers" ? { at: [servers, n], entry: "disabled" } : { at: [servers], entry: n });
      if (k === `mcphide:${m}:${file}`) for (const n of names(k)) out.push({ at: [servers], entry: n });
    }
  }
  for (const k of Object.keys(state.hashes)) {
    const m = /^mcp:[^:]+:(.*)#(.+)$/.exec(k);
    if (m && m[1] === file) out.push({ at: [servers], entry: m[2]! });
  }
  return out;
}

function journal(file: string, before: string, after: string) {
  try {
    appendJournal([{ timestamp: utc(new Date()), event: "overlay", item: file, agent: "all", scope: "repo", layer: "git", before, after, reason_code: null }]);
  } catch {
    // the journal is a record, never a reason to stop
  }
}

export const parkedReason = (file: string, why: "upstream" | "manual") =>
  `${file} is parked, so ${NAME} leaves it as the repo has it until ${why === "upstream" ? "you pull or merge the upstream change" : "HEAD moves"}`;

const refused = (reason_code: string, action: string): Gate => ({ kind: "refused", needsYou: { reason_code, action } });

export const handEditedText = (file: string) =>
  `${file} changed after ${NAME} edited it, so ${NAME} left it. Run ${NAME} park ${file} to keep your version and let git see the file again.`;

// Read-only: whether a planner may write `file` in worktree `wt`, and how. `trusted` is false when the agent
// that reads the file will not load it from this worktree; then a tracked file gets no overlay.
export async function overlayGate(wt: string, file: string, state: State, trusted = true): Promise<Gate> {
  const rel = relOf(wt, file);
  const e = await indexEntry(wt, rel);
  if (e === undefined) return refused("tracked_check_failed", `git ls-files failed in ${wt}; fix the checkout, then sync again.`);
  if (e === null) return { kind: "plain" };
  if (!trusted) return { kind: "skip" };
  const rec = readOverlay(state, file);
  if (rec?.parked) return { kind: "parked", why: rec.parked.why };
  const take: Gate = { kind: "overlay", worktree: wt, rel, base: e.blob };
  const dirty = refused(
    "tracked_file_dirty",
    `${file} is tracked by git and has uncommitted changes, so ${NAME} did not edit it; its edit would hide your change from git. Commit or discard the change, then sync again.`,
  );
  if (e.stage !== 0) return dirty;
  if (e.flag) {
    if (!rec) {
      return refused(
        "skip_worktree_foreign",
        `${file} is marked skip-worktree and ${NAME} did not set that flag, so it left the file alone. To let ${NAME} edit it and keep your local edit, run ${NAME} take-over ${file}. To clear the flag instead, run git -C "${wt}" update-index --no-skip-worktree -- ${rel}; git status then shows what the flag hid, and git -C "${wt}" checkout -- ${rel} drops it.`,
      );
    }
    if (rec.yours || rawHash(file) === rec.wrote || (await contentBlob(wt, rel)) === e.blob) return take;
    return refused("overlay_hand_edited", handEditedText(file));
  }
  if ((await out(wt, ["config", "--bool", "core.sparseCheckout"])) === "true") {
    return refused("sparse_checkout", `${wt} uses sparse checkout, so ${NAME} does not edit the tracked ${rel} there.`);
  }
  // git diff does not stat an assume-unchanged file, so compare the content itself too.
  const clean =
    (await git(wt, ["diff", "--quiet", "--", rel]))?.status === 0 &&
    (await git(wt, ["diff", "--cached", "--quiet", "--", rel]))?.status === 0 &&
    (await contentBlob(wt, rel)) === e.blob;
  if (clean || (rec && rawHash(file) === rec.wrote)) return take;
  return dirty;
}

export class OverlayBusyError extends Error {
  constructor(readonly path: string, why: string) {
    super(`${path}: git could not mark it skip-worktree (${why})`);
    this.name = "OverlayBusyError";
  }
}

export class OverlayHandEditedError extends Error {
  constructor(readonly path: string, readonly repoMoved = false, readonly recorded = true) {
    super(repoMoved
      ? `${path} now matches git's version, which changed while ${NAME} was syncing, so ${NAME} wrote nothing. Sync again.`
      : recorded
        ? `${path} was edited by hand while ${NAME} was syncing, so ${NAME} left your version in place. Commit or discard the change, or run ${NAME} park ${path} to keep it, then sync again.`
        : `${path} was edited by hand while ${NAME} was syncing, so ${NAME} left your version in place. Commit or discard the change, then sync again.`);
    this.name = "OverlayHandEditedError";
  }
}

// The step editFile runs just before its rename: refuse unless `current` (the bytes it is about to replace) is still
// what the gate saw, then record the new bytes and set the flag. A failed flag rolls the record back.
export function overlayWriter(state: State, file: string, g: { worktree: string; rel: string; base: string }) {
  return async (next: string, current: string | null, currentRaw: Buffer | null): Promise<void> => {
    const prev = state.keys[key(file)];
    const had = readOverlay(state, file);
    // editFile has just re-read the file and found `current`, so the raw bytes hash as the gate's rawHash does and git's filters see the same bytes.
    // A taken-over file holds your edit by design, so it is enplace's to write whatever it holds.
    const blob = !had?.yours && current !== null && currentRaw !== null && sha256(currentRaw) !== had?.wrote ? await contentBlob(g.worktree, g.rel) : null;
    const mine = !!had?.yours || (current !== null && currentRaw !== null && (sha256(currentRaw) === had?.wrote || blob === g.base));
    if (!mine) {
      const moved = current !== null && blob !== null && blob === (await indexEntry(g.worktree, g.rel))?.blob;
      throw new OverlayHandEditedError(file, moved, !!had);
    }
    // A hand edit that landed since enplace last wrote stays unrecorded until the next pass folds it, so wrote keeps its old value.
    const wrote = had?.yours && currentRaw !== null && sha256(currentRaw) !== had.wrote ? had.wrote : sha256(Buffer.from(next, "utf8"));
    putOverlay(state, file, { worktree: g.worktree, rel: g.rel, base: g.base, wrote, ...(had?.yours ? { yours: had.yours } : {}) });
    const blocked = saveState(state);
    const r = blocked ? null : await flag(g.worktree, g.rel, true);
    if (r?.status !== 0) {
      if (prev === undefined) delete state.keys[key(file)];
      else state.keys[key(file)] = prev;
      if (!blocked) saveState(state);
      throw new OverlayBusyError(file, blocked?.action ?? (r?.stderr.trim() || "git failed"));
    }
    if (!had) journal(file, "tracked", "overlay");
  };
}

// A taken-over file's record with any hand edit since enplace last wrote folded into your edits.
async function folded(state: State, file: string, rec: Overlay): Promise<Overlay> {
  const disk = readText(file);
  if (!rec.yours || rec.parked?.why === "upstream" || disk === null || sha256(Buffer.from(disk, "utf8")) === rec.wrote) return rec;
  // Your edits were made on rec.base; against the index blob, a repo change since would read as yours.
  const r = await runGit(rec.worktree, ["cat-file", "--filters", `--path=${rec.rel}`, rec.base], { raw: true }).catch(() => null);
  const committed = r?.status === 0 ? r.stdout : null;
  if (committed === null) return rec;
  try {
    return { ...rec, wrote: sha256(Buffer.from(disk, "utf8")), yours: { edits: localEdits(file, committed, disk, ownedEntries(state, file)) } };
  } catch (e) {
    if (e instanceof FormatError) return rec;
    throw e;
  }
}

export interface Lost {
  worktree: string;
  rel: string;
  base: string;
  wrote: string;
}

function inDiskOrder(next: string, disk: string, key: string): string {
  const at = (text: string) => (JSON.parse(text) as Record<string, unknown>)[key];
  const have = at(disk);
  const sorted = (v: unknown) => (Array.isArray(v) ? v.map((e) => JSON.stringify(e)).sort() : v);
  return isDeepStrictEqual(sorted(at(next)), sorted(have)) ? setMember(next, key, have) : next;
}

// A flagged file with no record that holds what `write` makes of the committed version, in any order of the entries
// under `key`, is enplace's own edit, its record lost. Null for any other content.
export async function lostOverlay(wt: string, file: string, state: State, key: string, write: (committed: string) => string | null | undefined): Promise<Lost | null> {
  const rel = relOf(wt, file);
  const e = await indexEntry(wt, rel);
  if (!e?.flag || e.stage !== 0 || readOverlay(state, file)) return null;
  const committed = await committedText(wt, rel);
  const disk = readText(file);
  if (committed === null || disk === null) return null;
  try {
    const next = write(committed);
    if (!next || inDiskOrder(next, disk, key) !== disk) return null;
  } catch {
    return null;
  }
  return { worktree: wt, rel, base: e.blob, wrote: sha256(Buffer.from(disk, "utf8")) };
}

export function adoptOverlay(state: State, file: string, lost: Lost) {
  putOverlay(state, file, { ...lost });
  journal(file, "flagged", "overlay");
}

// Writes the committed file with your edits on it, and keeps the flag, which is yours.
async function writeYours(file: string, rec: Overlay): Promise<{ text: string; edits: LocalEdit[]; conflicts: Conflict[] } | null> {
  const committed = await committedText(rec.worktree, rec.rel);
  if (committed === null || !rec.yours) return null;
  let r: ReturnType<typeof replay>;
  try {
    r = replay(file, committed, rec.yours.edits);
  } catch (e) {
    if (e instanceof FormatError) return null;
    throw e;
  }
  await editFile(file, () => r.text, { overlay: async () => void (await flag(rec.worktree, rec.rel, true)) });
  // editFile skips a write that changes nothing, and with it the hook that sets the flag.
  await flag(rec.worktree, rec.rel, true);
  return r;
}

export const conflictNeeds = (file: string, conflicts: Conflict[]): NeedsYou[] =>
  conflicts.map((c) => ({
    reason_code: "local_edit_conflict",
    action: `The repo changed ${shownPath(c.path) || "the top level"} in ${file}, and so did your local edit. ${NAME} kept the repo's value and dropped yours; edit the file again if you still want it.`,
  }));

// Takes enplace's edit out of a file: the repo's version comes back when the content is what enplace wrote
// or already the repo's; otherwise the content stays and git sees it. Returns false when it kept the content.
async function takeOut(state: State, file: string, rec: Overlay): Promise<boolean> {
  const mine = rawHash(file) === rec.wrote || (await contentBlob(rec.worktree, rec.rel)) === (await indexEntry(rec.worktree, rec.rel))?.blob;
  await flag(rec.worktree, rec.rel, false);
  if (mine) await restore(rec.worktree, rec.rel);
  return mine;
}

async function upstreamChanged(wt: string, rel: string, base: string): Promise<boolean> {
  const up = await out(wt, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (!up) return false;
  const upBlob = await blobAt(wt, up, rel);
  if (upBlob === base) return false;
  const mb = await out(wt, ["merge-base", "HEAD", up]);
  return !!mb && (await blobAt(wt, mb, rel)) !== upBlob;
}

async function park(state: State, file: string, rec: Overlay, why: "upstream" | "manual"): Promise<"parked" | "released" | "stuck"> {
  const head = (await out(rec.worktree, ["rev-parse", "HEAD"])) ?? "";
  if (rec.yours) {
    // A pull needs the repo's version on disk; a manual park keeps your edits and only takes enplace's out.
    const kept = await folded(state, file, rec);
    if (why === "upstream") {
      await flag(kept.worktree, kept.rel, false);
      await restore(kept.worktree, kept.rel);
    } else if (!(await writeYours(file, kept))) return "released";
    dropEntries(state, file);
    putOverlay(state, file, { ...kept, wrote: rawHash(file) ?? kept.wrote, parked: { head, why } });
    journal(file, "overlay", "parked");
    return "parked";
  }
  const mine = await takeOut(state, file, rec);
  if (!mine && !(await forget(state, file, rec))) return "stuck";
  dropEntries(state, file);
  if (mine) putOverlay(state, file, { ...rec, parked: { head, why } });
  const after = mine ? "parked" : "released";
  journal(file, "overlay", after);
  return after;
}

// A rebase, merge or cherry-pick that has stopped leaves the index in flux; a parked edit stays out until it ends.
async function operationInProgress(wt: string): Promise<boolean> {
  for (const name of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
    const p = await out(wt, ["rev-parse", "--git-path", name]);
    if (p && existsSync(isAbsolute(p) ? p : join(wt, p))) return true;
  }
  return false;
}

async function flaggedIn(wt: string): Promise<string[]> {
  const at = await indexView(wt);
  if (at && !at.prefix) return [...at.view.entries].flatMap(([rel, e]) => (e.tag.toUpperCase() === "S" ? [rel] : []));
  const r = await runGit(wt, ["ls-files", "-v", "-z"], { maxBuffer: 256 * 1024 * 1024 }).catch(() => null);
  return r?.status === 0 ? r.stdout.split("\0").filter((l) => /^s /i.test(l)).map((l) => l.slice(2)) : [];
}

export interface Recover {
  worktrees: string[];
  // Files a planner will record again as its own exact edit.
  exact: () => Promise<ReadonlySet<string>>;
}

async function recoverFlagged(state: State, worktrees: string[], exact: Recover["exact"], report: OverlayReport) {
  const flagged: string[] = [];
  for (const wt of worktrees) {
    for (const rel of await flaggedIn(wt)) {
      const file = join(wt, rel);
      if (!readOverlay(state, file) && existsSync(file)) flagged.push(file);
    }
  }
  if (!flagged.length) return;
  const last = new Map(readJournal().filter((e) => e.event === "overlay").map((e) => [e.item, e.after]));
  const ours = flagged.filter((f) => last.get(f) === "overlay" || last.get(f) === "taken_over");
  if (!ours.length) return;
  const plain = await exact();
  for (const file of ours) {
    if (plain.has(file)) continue;
    const release = ownedIn(state, file) ? undefined : releaseCodexRegion;
    if ((await takeOverOverlay(state, file, false, release)).kind !== "taken") continue;
    report.unchanged.push({
      items: [], reason_code: "overlay_recovered",
      reason: `${NAME} had lost its record of ${file}, so it took the file over and kept every difference from the committed version as yours, including any entry ${NAME} wrote itself; remove by hand what you do not want`,
    });
  }
}

// Before render: bring each record in line with what git and the file say now (pull, reset, a cleared flag),
// and park a file upstream changed so the next pull succeeds. `recover` also takes back files whose record is lost.
export async function preflightOverlays(state: State, inScope: (wt: string) => boolean, recover?: Recover): Promise<OverlayReport> {
  const report: OverlayReport = { needsYou: [], unchanged: [] };
  if (recover) await recoverFlagged(state, recover.worktrees.filter(inScope), recover.exact, report);
  for (const file of overlayFiles(state)) {
    const rec = readOverlay(state, file);
    if (!rec) {
      putOverlay(state, file, null);
      continue;
    }
    const { worktree: wt, rel } = rec;
    if (!existsSync(wt)) {
      dropEntries(state, file);
      putOverlay(state, file, null);
      continue;
    }
    if (!inScope(wt)) continue;
    const e = await indexEntry(wt, rel);
    if (e === undefined) continue;
    if (e === null) {
      dropEntries(state, file);
      putOverlay(state, file, null);
      continue;
    }
    if (rec.yours) {
      await preflightTakenOver(state, file, rec, e, report);
      continue;
    }
    if (rec.parked) {
      const head = await out(wt, ["rev-parse", "HEAD"]);
      if (!head || (await operationInProgress(wt))) continue;
      if (head !== rec.parked.head && rec.parked.why === "upstream" && e.blob === rec.base && (await upstreamChanged(wt, rel, e.blob))) {
        // Upstream's change is not merged yet; re-applying now would block the pull again.
        putOverlay(state, file, { ...rec, parked: { head, why: "upstream" } });
        continue;
      }
      if (head !== rec.parked.head || e.blob !== rec.base) {
        putOverlay(state, file, { worktree: wt, rel, base: e.blob, wrote: rec.wrote });
        journal(file, "parked", "overlay");
      }
      continue;
    }
    const wrote = rawHash(file) === rec.wrote;
    const asIndex = async () => (await contentBlob(wt, rel)) === e.blob;
    if (e.blob !== rec.base) {
      if (wrote) {
        await flag(wt, rel, false);
        await restore(wt, rel);
      } else if (await asIndex()) {
        if (e.flag) await flag(wt, rel, false);
      } else {
        if (e.flag) await flag(wt, rel, false);
        if (!(await forget(state, file, rec))) continue;
        dropEntries(state, file);
        report.needsYou.push({ reason_code: "overlay_hand_edited", action: `${file} changed after ${NAME} edited it and the repo moved on, so ${NAME} let go of it and git sees your version. Commit or discard it, then sync again.` });
        continue;
      }
      dropEntries(state, file);
      putOverlay(state, file, { ...rec, base: e.blob });
      continue;
    }
    if (!e.flag) {
      if (wrote) await flag(wt, rel, true);
      else if (await asIndex()) dropEntries(state, file);
      else {
        dropEntries(state, file);
        putOverlay(state, file, null);
        journal(file, "overlay", "released");
        report.unchanged.push({ items: [], reason_code: "overlay_unflagged", reason: `${file} lost its skip-worktree flag and was changed by hand, so ${NAME} let go of it and git sees it again` });
      }
      continue;
    }
    if (!wrote && !(await asIndex())) continue;
    if (await upstreamChanged(wt, rel, rec.base)) {
      if ((await park(state, file, rec, "upstream")) === "parked") report.unchanged.push(parkedNote(file));
    }
  }
  return report;
}

// The same pass for a file you handed over: your edits go back on after a pull, and stay yours through a hand edit.
async function preflightTakenOver(state: State, file: string, rec: Overlay, e: IndexEntry, report: OverlayReport) {
  const { worktree: wt, rel } = rec;
  if (rec.parked) {
    const head = await out(wt, ["rev-parse", "HEAD"]);
    if (!head || (await operationInProgress(wt))) return;
    const moved = head !== rec.parked.head || e.blob !== rec.base;
    if (!moved) return;
    if (rec.parked.why === "upstream" && e.blob === rec.base && (await upstreamChanged(wt, rel, e.blob))) {
      putOverlay(state, file, { ...rec, parked: { head, why: "upstream" } });
      return;
    }
    if (rec.parked.why !== "manual" && rawHash(file) !== rec.wrote && (await contentBlob(wt, rel)) !== e.blob) {
      report.needsYou.push({ reason_code: "tracked_file_dirty", action: `${file} was changed after the pull and git sees the change, so ${NAME} did not put your local edit back. Commit or discard the change git shows, then sync again; your stored local edit is kept and returns after that.` });
      return;
    }
    return reapply(state, file, rec.parked.why === "manual" && e.blob === rec.base ? await folded(state, file, rec) : rec, e, report);
  }
  if (!e.flag) {
    if (rawHash(file) === rec.wrote) {
      await flag(wt, rel, true);
      return;
    }
    dropEntries(state, file);
    putOverlay(state, file, null);
    journal(file, "taken_over", "released");
    report.unchanged.push({ items: [], reason_code: "overlay_unflagged", reason: `${file} lost its skip-worktree flag and was changed by hand, so ${NAME} let go of it and git sees it again` });
    return;
  }
  if (e.blob !== rec.base) return reapply(state, file, await folded(state, file, rec), e, report);
  const now = await folded(state, file, rec);
  if (now !== rec) putOverlay(state, file, now);
  if (await upstreamChanged(wt, rel, rec.base)) {
    await park(state, file, now, "upstream");
    report.unchanged.push({
      items: [], reason_code: "overlay_parked",
      reason: `${file} changed upstream, so ${NAME} put the repo's version back until you pull or merge; your local edit to it is kept and returns after the pull`,
    });
  }
}

// Puts your edits on the file's new committed version, then lets render add enplace's.
async function reapply(state: State, file: string, rec: Overlay, e: IndexEntry, report: OverlayReport) {
  const r = await writeYours(file, rec);
  if (!r) {
    report.needsYou.push({ reason_code: "local_edit_unreadable", action: `${NAME} could not read ${file} as the repo commits it, so it did not put your local edit back. It keeps your edit; fix the file, then sync again.` });
    return;
  }
  dropEntries(state, file);
  putOverlay(state, file, { worktree: rec.worktree, rel: rec.rel, base: e.blob, wrote: sha256(Buffer.from(r.text, "utf8")), yours: { edits: r.edits } });
  journal(file, "parked", "taken_over");
  report.needsYou.push(...conflictNeeds(file, r.conflicts));
}

const parkedNote = (file: string): Unchanged => ({
  items: [], reason_code: "overlay_parked",
  reason: `${file} changed upstream, so ${NAME} took its edits out until you pull or merge the upstream change, and git pull can update the file`,
});

export type Unread = { why: "agent" } | { why: "trust"; agents: string[] };

export interface SettleOptions {
  unread?: (rec: Overlay) => Unread | null;
  // A full sync reports an overlay in a checkout it did not scan, and leaves it as it is.
  outside?: boolean;
}

const outsideNeed = (file: string, rec: Overlay): NeedsYou => ({
  reason_code: "overlay_outside_roots",
  action: `${file} still has ${NAME}'s edits hidden from git, but ${rec.worktree} is no longer under search_roots, so ${NAME} does not update them and git pull there can refuse while git status looks clean. Run ${NAME} park ${file} to take them out, or add the checkout to search_roots.`,
});

const releasedNote = (file: string, rec: Overlay, items: string[], u: Unread): Unchanged => ({
  items, reason_code: "overlay_released",
  reason: u.why === "agent"
    ? `No agent in the policy reads ${file}, so ${NAME} took its edits out and git sees the repo's version`
    : `${u.agents.join(", ")} does not trust ${rec.worktree}, so ${NAME} took its edits out of ${file} and git sees the repo's version; trust the project and sync again to bring them back`,
});

// After render: a file with no entry enplace owns, or one no planner reaches, goes back to the repo's version and loses its flag.
export async function settleOverlays(state: State, inScope: (wt: string) => boolean, opts: SettleOptions = {}): Promise<OverlayReport> {
  const report: OverlayReport = { needsYou: [], unchanged: [] };
  for (const file of overlayFiles(state)) {
    const rec = readOverlay(state, file);
    if (!rec || rec.parked) continue;
    if (!inScope(rec.worktree)) {
      if (opts.outside && existsSync(rec.worktree)) report.needsYou.push(outsideNeed(file, rec));
      continue;
    }
    const unread = opts.unread?.(rec) ?? null;
    if (!unread && ownedIn(state, file)) continue;
    if (rec.yours) {
      // A taken-over file stays taken over: enplace takes only its own edits out.
      const kept = await folded(state, file, rec);
      if (unread) dropEntries(state, file);
      const r = await writeYours(file, kept);
      if (r) putOverlay(state, file, { ...kept, wrote: sha256(Buffer.from(r.text, "utf8")), yours: { edits: r.edits } });
      continue;
    }
    const items = ownedItems(state, file);
    if (unread) dropEntries(state, file);
    const e = existsSync(rec.worktree) ? await indexEntry(rec.worktree, rec.rel) : null;
    if (e === undefined) continue;
    if (e === null) {
      putOverlay(state, file, null);
      continue;
    }
    const mine = await takeOut(state, file, rec);
    if (!(await forget(state, file, rec))) continue;
    journal(file, "overlay", "released");
    if (!mine) report.needsYou.push({ reason_code: "overlay_hand_edited", action: `${file} changed after ${NAME} edited it; ${NAME} no longer needs the edit, so it let go of the file and git sees your version. Commit or discard it.` });
    else if (unread) report.unchanged.push(releasedNote(file, rec, items, unread));
  }
  return report;
}

// Read-only, for status.
export async function inspectOverlays(state: State, inScope: (wt: string) => boolean): Promise<OverlayReport> {
  const report: OverlayReport = { needsYou: [], unchanged: [] };
  for (const file of overlayFiles(state)) {
    const rec = readOverlay(state, file);
    if (!rec || !existsSync(rec.worktree)) continue;
    if (!inScope(rec.worktree)) {
      if (!rec.parked) report.needsYou.push(outsideNeed(file, rec));
      continue;
    }
    if (rec.parked) {
      report.unchanged.push({ items: [], reason_code: "overlay_parked", reason: `${file} is parked: ${NAME} took its edits out and puts them back ${rec.parked.why === "upstream" ? "after you pull or merge the upstream change" : "when HEAD moves"}, or after ${NAME} park --undo` });
      continue;
    }
    const items = ownedItems(state, file);
    const yours = rec.yours ? `, and keeps ${rec.yours.edits.length === 1 ? "your local edit" : `your ${rec.yours.edits.length} local edits`} to it` : "";
    report.unchanged.push({
      items, reason_code: "tracked_overlay",
      reason: `${NAME} edits the tracked ${file}${items.length ? ` for ${items.join(", ")}` : ""}${yours}, and git ignores the change (skip-worktree)`,
    });
    if (await upstreamChanged(rec.worktree, rec.rel, rec.base)) {
      const e = await indexEntry(rec.worktree, rec.rel);
      const handEdited = !rec.yours && !!e && rawHash(file) !== rec.wrote && (await contentBlob(rec.worktree, rec.rel)) !== e.blob;
      // A manual park of a taken-over file keeps your edit and the flag, so only sync's upstream park unblocks the pull.
      const run = handEdited ? `Run ${NAME} park ${file}` : rec.yours ? `Run ${NAME} sync --here` : `Run ${NAME} sync --here or ${NAME} park ${file}`;
      report.needsYou.push({
        reason_code: "overlay_blocks_pull",
        action: `${file} changed upstream, so git pull in ${rec.worktree} will refuse with "local changes would be overwritten" while git status looks clean. ${run}, then pull.`,
      });
    }
  }
  return report;
}

// A park that put the repo's version back does not read git's answer. Of the overlay files given, those git still
// holds skip-worktree on, with their records put back so the next park tries again.
export async function reopenFlagged(state: State, recs: { file: string; rec: Overlay }[]): Promise<string[]> {
  const stuck: string[] = [];
  for (const { file, rec } of recs) {
    const e = await indexEntry(rec.worktree, rec.rel);
    if (e !== undefined && !e?.flag) continue;
    putOverlay(state, file, rec);
    stuck.push(file);
  }
  return stuck;
}

export interface ParkResult {
  parked: string[];
  released: { file: string; items: string[] }[];
  undone: string[];
  stuck: string[];
}

// Parks the overlays `pick` selects; with undo, lets parked ones return at the next sync.
export async function parkOverlays(state: State, pick: (file: string, rec: Overlay) => boolean, undo: boolean): Promise<ParkResult> {
  const res: ParkResult = { parked: [], released: [], undone: [], stuck: [] };
  for (const file of overlayFiles(state)) {
    const rec = readOverlay(state, file);
    if (!rec || !pick(file, rec)) continue;
    if (undo) {
      if (!rec.parked) continue;
      const { parked: _, ...rest } = rec;
      putOverlay(state, file, rest);
      journal(file, "parked", "overlay");
      res.undone.push(file);
      continue;
    }
    if (rec.parked || !existsSync(rec.worktree)) continue;
    const items = ownedItems(state, file);
    const outcome = await park(state, file, rec, "manual");
    if (outcome === "parked") res.parked.push(file);
    else if (outcome === "released") res.released.push({ file, items });
    else res.stuck.push(file);
  }
  return res;
}

export type TakeOverResult = { kind: "taken" | "already"; edits: number } | { kind: "refused"; needsYou: NeedsYou };

// Takes over a tracked file whose skip-worktree flag you set: enplace may edit it, and your edit stays yours.
export async function takeOverOverlay(state: State, given: string, dryRun = false, clean = (text: string) => text): Promise<TakeOverResult> {
  const no = (reason_code: string, action: string): TakeOverResult => ({ kind: "refused", needsYou: { reason_code, action } });
  if (!supported(given)) return no("takeover_unsupported", `${NAME} can take over JSON and TOML files only; ${given} is neither.`);
  const top = await out(dirname(given), ["rev-parse", "--show-toplevel"]);
  if (!top) return no("takeover_not_tracked", `${given} is not inside a git worktree.`);
  const wt = realpathSync(top);
  const rel = relOf(wt, realpathSync(given));
  const file = join(wt, rel);
  const e = await indexEntry(wt, rel);
  if (e === undefined) return no("tracked_check_failed", `git ls-files failed in ${wt}; fix the checkout, then try again.`);
  if (e === null) return no("takeover_not_tracked", `git does not track ${file}, so ${NAME} can edit it without taking anything over.`);
  const rec = readOverlay(state, file);
  if (rec?.yours) return { kind: "already", edits: rec.yours.edits.length };
  if (rec) return no("takeover_own_flag", `${NAME} set the skip-worktree flag on ${file} itself, so there is nothing to take over.`);
  if (!e.flag) return no("takeover_not_flagged", `${file} is not marked skip-worktree. ${NAME} edits a clean tracked file on its own; mark it with git update-index --skip-worktree first if your local edit should stay out of git.`);
  if (e.stage !== 0) return no("tracked_file_dirty", `${file} has a merge in progress; finish it, then try again.`);
  const committed = await committedText(wt, rel);
  const disk = readText(file);
  if (committed === null || disk === null) return no("takeover_unreadable", `${NAME} could not read ${file} or its committed version.`);
  let text: string;
  let edits: LocalEdit[];
  try {
    text = clean(disk);
    edits = localEdits(file, committed, text);
  } catch (err) {
    if (err instanceof FormatError || err instanceof CodexRegionError) return no("takeover_unreadable", `${file}: ${err.message}, so ${NAME} cannot tell your edit apart from the repo's.`);
    throw err;
  }
  if (text !== disk && !dryRun) await editFile(file, (cur) => (cur === null ? undefined : clean(cur)), { overlay: async () => {} });
  putOverlay(state, file, { worktree: wt, rel, base: e.blob, wrote: sha256(Buffer.from(text, "utf8")), yours: { edits } });
  if (!dryRun) journal(file, "flagged", "taken_over");
  return { kind: "taken", edits: edits.length };
}

// Hands a taken-over file back: the committed file with your edits on it, still flagged, and no record.
// Returns the edits the repo's value won over, or null when the file was left as it is.
export async function handBack(state: State, file: string): Promise<Conflict[] | null> {
  const rec = readOverlay(state, file);
  if (!rec?.yours) return null;
  const kept = await folded(state, file, rec);
  let conflicts: Conflict[] = [];
  if (existsSync(kept.worktree) && (await indexEntry(kept.worktree, kept.rel))) {
    const r = await writeYours(file, kept);
    if (!r) return null;
    conflicts = r.conflicts;
  }
  dropEntries(state, file);
  putOverlay(state, file, null);
  journal(file, "taken_over", "released");
  return conflicts;
}
