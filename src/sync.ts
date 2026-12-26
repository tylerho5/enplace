import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, relative, sep } from "node:path";
import { safeMessage } from "./agents/mcpserver.js";
import { activeAgents, loadRegistry, type AgentDef, type Env } from "./agents/registry.js";
import { capture } from "./capture.js";
import { checkoutAt, configDir, discoverCheckouts, expandHome, listHooks, listLibrary, loadDevice, triggersOf, type Checkout, type Device } from "./device.js";
import type { Runner } from "./exec.js";
import { runCommand } from "./exec.js";
import { deviceTokenFile, readOrCreateToken, recordDeviceToken } from "./dashboard/hub.js";
import { discoverInventory } from "./external.js";
import { DEVICES_DIR, inventoryFile, readInventories, writeInventory } from "./inventory.js";
import { ensureGitHooks } from "./hooks/git.js";
import { removeSessionHooks } from "./hooks/session.js";
import { installedLaunch, type Launch } from "./hooks/launch.js";
import { renderManagedHooks, type HookChange } from "./hooks/managed/render.js";
import { runGit } from "./git.js";
import { replaceFileSync } from "./fsedit.js";
import { clearIndexViews, warmIndexViews } from "./gitindex.js";
import { adopt, EDIT_SETTLE_MS, scanIntake, settled } from "./intake.js";
import { BUNDLED_SKILL, ensureBundledSkill } from "./install.js";
import { DEVICE_FILE, NAME, POLICY_FILE } from "./name.js";
import { agentLabel, exitCode, renderJson, renderText, skippedResult, type Change, type NeedsYou, type Result, type Unchanged } from "./output.js";
import { stripExternal } from "./policy/edit.js";
import type { Policy } from "./policy/types.js";
import { classifyRemote, commitAndPush, commitLocal, dirtyPaths, ensureIgnore, fetchFailureAction, flaggedAction, lockHolderPid, mergeMoves, pull, pushFailureAction, upstreamRef, withCommandLock, withLock, withMoves, type FollowMove, type PullState, type PushResult } from "./repo.js";
import { applyLinks, inside, planLinks, type Action, type ExcludeAction } from "./render/links.js";
import { renderSkillManifests } from "./render/skill-manifest.js";
import { applyMcp, planMcp, type McpAction } from "./render/mcp.js";
import { applyOverrides, exactLost, planOverrides, planUserOverrides, type OverrideAction } from "./render/overrides.js";
import { pluginStates } from "./render/plugin-state.js";
import { planPlugins } from "./render/plugins.js";
import { appendJournal, journalFile, utc, type JournalEvent } from "./journal.js";
import { ownedItems, preflightOverlays, settleOverlays } from "./overlay.js";
import { unreadOverlay } from "./overlay-readers.js";
import { getSecret, setSecret } from "./secrets.js";
import { dropReplaced } from "./replaced.js";
import { loadState, saveState, seenCheckouts, type State } from "./state.js";
import { clearRemoved } from "./surfaces.js";
import { pinTree, pruneTrees } from "./sources/cache.js";
import { captureNative, sourcePlugins } from "./sources/capture.js";
import { droppedFollows, parsePolicyAt, refreshSources, type PinMove } from "./sources/catalog.js";
import { applyNative, planNative } from "./sources/native.js";

export type Stage = "pull" | "intake" | "capture" | "external" | "commit" | "render" | "journal";
export type StageState = "done" | "not_run" | "failed";

export interface SyncDeps {
  run?: Runner;
  getSecret?: (name: string) => Promise<string | null>;
  setSecret?: (name: string, value: string) => Promise<unknown>;
  clock?: () => Date;
  cwd?: string;
  platform?: NodeJS.Platform;
  env?: Env;
  managedSettingsFile?: string;
  launch?: Launch;
  // Content a command reads from stdin, in place of the process's own.
  stdin?: Buffer | string;
  // How long a command a person runs waits for the lock before it reports busy.
  lockWaitMs?: number;
  // Set when the process is stopping: the sync starts no further stage and ends at the next stage boundary.
  signal?: AbortSignal;
}

export interface SyncOptions {
  scope: "here" | "all";
  quiet: boolean;
  // With scope all, also render and record the checkout at the working directory.
  withCwd?: boolean;
  // Servers to bring back where an agent removed them on this device, at locations of these MCP kinds.
  restore?: { names: string[]; kinds?: string[] };
}

export interface SyncCounts {
  pulled_commits: number;
  adopted_skills: number;
  captured_changes: number;
  rendered_files: number;
  pushed_commits: number;
}

export interface SyncResult extends Result {
  stages: Record<Stage, StageState>;
  counts: SyncCounts;
  quiet: boolean;
  render: RenderOutcome[];
}

// A3: what a render actually did per destination, so commands report rendered effects, not projected ones.
export interface RenderOutcome {
  destination: string;
  agent: string;
  scope: string;
  item?: string;
  layer: "config";
  before: string;
  after: string;
  state: "applied" | "unchanged" | "failed";
  reason_code?: string;
}

const STAGES: Stage[] = ["pull", "intake", "capture", "external", "commit", "render", "journal"];
const WRITABLE: PullState[] = ["ok", "ahead", "offline", "fetch_failed"];
const DEDUPED = new Set(["definition_conflict", "managed_field_changed"]);
// The asks that mean one file's write failed; a hand-entry ask still lets the rest of the render land.
const WRITE_FAILURES = new Set(["tracked_path", "tracked_check_failed", "override_failed", "overlay_hand_edited", "hand_edited"]);

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function note(reason_code: string, reason: string): Unchanged {
  return { items: [], reason_code, reason, text: reason.endsWith(".") ? reason : `${reason}.` };
}

function storeNote(out: { needsYou: NeedsYou[] }, blocked: NeedsYou | null | undefined): void {
  if (blocked && !out.needsYou.some((n) => n.reason_code === blocked.reason_code && n.action === blocked.action)) out.needsYou.push(blocked);
}

function emptyResult(quiet: boolean): SyncResult {
  return {
    status: "no_change", changed: [], effect: [], unchanged: [], needsYou: [], next: [], quiet, render: [],
    stages: Object.fromEntries(STAGES.map((s) => [s, "not_run"])) as Record<Stage, StageState>,
    counts: { pulled_commits: 0, adopted_skills: 0, captured_changes: 0, rendered_files: 0, pushed_commits: 0 },
  };
}

function noteResult(quiet: boolean, n: Unchanged, next: string[] = []): SyncResult {
  return { ...emptyResult(quiet), changedText: "Nothing.", unchanged: [n], next };
}

export function syncOutput(r: SyncResult, json: boolean): string | null {
  if (r.quiet && exitCode(r) === 0) return null;
  return json ? renderJson(r) : renderText(r);
}

export async function git(repo: string, args: string[]): Promise<string | null> {
  const r = await runGit(repo, args).catch(() => null);
  return r?.status === 0 ? r.stdout : null;
}

export const countRange = async (repo: string, args: string[]) => Number((await git(repo, ["rev-list", "--count", ...args])) ?? 0);

function writeAtomic(file: string, text: string, stillCurrent: () => boolean): boolean {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    if (replaceFileSync(tmp, file, { stillCurrent })) return true;
    rmSync(tmp, { force: true });
    return false;
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return normalize(p);
  }
}

function readersOf(registry: Record<string, AgentDef>, agents: string[], dir: string): string[] {
  const d = realOr(dir);
  return agents.filter((a) => {
    const roots = registry[a]!.skillRoots;
    return roots.user.some((r) => realOr(expandHome(r.path)) === d) || roots.project.some((r) => d.endsWith(`${sep}${normalize(r.path)}`));
  });
}

function mcpOwner(registry: Record<string, AgentDef>, agents: string[], a: McpAction): string {
  if (a.kind === "claude" || a.kind === "connectors") return "claude";
  if (a.kind === "exclude") return "all";
  const hit = agents.find((id) => {
    const m = registry[id]!.mcp;
    if (m.format === "claude") return false;
    return (m.user && realOr(expandHome(m.user)) === realOr(a.file)) || (m.project && a.file.endsWith(`${sep}${normalize(m.project)}`));
  });
  return hit ?? "all";
}

function mcpEffect(op: string): [string, string] {
  if (op === "mcp_hide") return ["enabled", "disabled"];
  if (op === "mcp_unhide") return ["disabled", "enabled"];
  if (op === "mcp_add") return ["absent", "enabled"];
  if (op === "mcp_remove") return ["enabled", "absent"];
  return ["outdated", "enabled"];
}

const SYNC_SUBJECT = `${NAME}: sync from `;

function commitMessage(device: string, changed: Change[]): string {
  const items = [...new Set(changed.filter((c) => c.operation !== "give").map((c) => `${c.operation} ${c.item}`))];
  const head = items.slice(0, 3).join(", ") + (items.length > 3 ? `, +${items.length - 3} more` : "");
  return `${SYNC_SUBJECT}${device}${head ? `: ${head}` : ""}`;
}

export interface Ctx {
  opts: SyncOptions;
  run: Runner;
  getSecret: (name: string) => Promise<string | null>;
  setSecret: (name: string, value: string) => Promise<unknown>;
  now: () => Date;
  cwd: string;
  env: Env;
  managedSettingsFile?: string;
  launch: Launch;
  deps: SyncDeps;
}

export function context(opts: SyncOptions, deps: SyncDeps): Ctx {
  return {
    opts, deps, run: deps.run ?? runCommand,
    getSecret: deps.getSecret ?? ((n) => getSecret(n)),
    setSecret: deps.setSecret ?? ((n, v) => setSecret(n, v)),
    now: deps.clock ?? (() => new Date()), cwd: deps.cwd ?? process.cwd(), env: deps.env ?? process.env,
    managedSettingsFile: deps.managedSettingsFile, launch: deps.launch ?? installedLaunch(),
  };
}

type Loaded = { device: Device } | { result: Unchanged | NeedsYou; missing: boolean };

export function readDevice(): Loaded {
  try {
    return { device: loadDevice() };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return { missing: true, result: note("device_missing", `${join(configDir(), DEVICE_FILE)} does not exist; ${NAME} did nothing`) };
    }
    return { missing: false, result: { reason_code: "device_invalid", action: `Fix ${join(configDir(), DEVICE_FILE)} (${safeMessage(e)}), then sync again.` } };
  }
}

const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
// A home directory under git holds the user's own agent files, which a checkout render would overwrite.
const isHome = (dir: string) => samePath(realOr(dir), realOr(homedir()));


// Scope all renders the search_roots checkouts plus the starting checkout and every recorded one still on disk with its origin.
export async function scopeCheckouts(ctx: Pick<Ctx, "opts" | "cwd">, device: Device, state: State, notes: Unchanged[]): Promise<{ scoped: Device; here: Checkout | null; resolved: Checkout[]; needsYou: NeedsYou[] }> {
  const needsYou: NeedsYou[] = [];
  const resolved: Checkout[] = [];
  // A linked worktree can have its own origin, so only a lookup made in the main checkout is reused.
  const keep = (c: Checkout | null, from: string) => {
    if (c?.path === from) resolved.push(c);
    return c;
  };
  if (ctx.opts.scope === "all") {
    const usable = (c: Checkout | null, identity = c?.identity) =>
      c?.identity && c.identity === identity && c.worktrees.length > 0 && !c.worktrees.some(isHome) ? c : null;
    const lookups = new Map<string, Promise<Checkout>>();
    const lookUp = (path: string) => lookups.get(path) ?? lookups.set(path, checkoutAt(path)).get(path)!;
    const here = keep(usable(ctx.opts.withCwd ? await lookUp(ctx.cwd).catch(() => null) : null), ctx.cwd);
    const seen = await Promise.all(seenCheckouts(state).map(async ([identity, path]) => {
      if (!existsSync(path)) return null;
      try {
        return keep(usable(await lookUp(path), identity), path);
      } catch (e) {
        needsYou.push({
          reason_code: "checkout_unreadable", scope: `repo:${identity}`,
          action: `git could not read ${path} (${safeMessage(e).split(/\r?\n/)[0]}); ${NAME} skipped it and left its links and settings as they are. Fix the checkout, then sync again.`,
        });
        return null;
      }
    }));
    const extra = [...new Set([here, ...seen].flatMap((c) => (c ? [c.path] : [])))].filter((p) => !device.searchRoots.includes(p));
    return { scoped: extra.length ? { ...device, searchRoots: [...device.searchRoots, ...extra] } : device, here, resolved, needsYou };
  }
  const here = await checkoutAt(ctx.cwd).catch(() => null);
  if (!here || here.worktrees.length === 0) {
    notes.push(note("cwd_not_repo", `${ctx.cwd} is not a git checkout; synced user scope only`));
    return { scoped: { ...device, searchRoots: [] }, here: null, resolved, needsYou };
  }
  keep(here, ctx.cwd);
  return { scoped: { ...device, searchRoots: [here.path] }, here, resolved, needsYou };
}

// What a dry run and status plan against: the scoped device and the checkouts found under it, as sync renders them.
export async function planningInputs(ctx: Pick<Ctx, "opts" | "cwd">, device: Device, state: State, notes: Unchanged[]) {
  const { scoped, here, resolved, needsYou } = await scopeCheckouts(ctx, device, state, notes);
  const checkouts = await discoverCheckouts(scoped, undefined, resolved);
  await warmIndexViews(checkouts.flatMap((c) => c.worktrees));
  dropReplaced(state, checkouts.flatMap((c) => c.worktrees));
  return { scoped, here, needsYou, checkouts };
}

function hereFilter(registry: Record<string, AgentDef>, agents: string[], scope: SyncOptions["scope"], here: Checkout | null) {
  if (scope === "all") return { link: () => true, mcp: () => true };
  const userDirs = new Set(agents.flatMap((a) => registry[a]!.skillRoots.user.map((r) => realOr(expandHome(r.path)))));
  const userFiles = new Set(agents.flatMap((a) => (registry[a]!.mcp.user ? [realOr(expandHome(registry[a]!.mcp.user!))] : [])));
  const inHere = (p: string) => !!here && here.worktrees.some((w) => w === p || inside(w, p));
  return {
    link: (a: Action) => a.kind !== "unlink" || inHere(a.path) || userDirs.has(realOr(dirname(a.path))),
    mcp: (a: McpAction) => {
      if (a.kind === "claude") return a.cwd === null || a.cwd === here?.path;
      if (a.kind === "connectors" || a.kind === "exclude") return true;
      return inHere(a.file) || userFiles.has(realOr(a.file));
    },
  };
}

export async function sync(opts: SyncOptions, deps: SyncDeps = {}): Promise<SyncResult> {
  const loaded = readDevice();
  if (!("device" in loaded)) {
    if (loaded.missing) return noteResult(opts.quiet, loaded.result as Unchanged, [`Run ${NAME} install-device.`]);
    return { ...emptyResult(opts.quiet), changedText: "Nothing.", needsYou: [loaded.result as NeedsYou] };
  }
  const locked = () => syncLocked(opts, deps, loaded.device);
  const r = await (opts.quiet ? withLock(locked) : withCommandLock(locked, deps.lockWaitMs)).catch((e: unknown) => failed(opts.quiet, e));
  if (r === "busy") return { ...emptyResult(opts.quiet), ...skippedResult("sync_busy", `${NAME} sync`, lockHolderPid()) };
  return r;
}

const failed = (quiet: boolean, e: unknown): SyncResult =>
  ({ ...emptyResult(quiet), changedText: "Nothing.", needsYou: [{ reason_code: "sync_failed", action: `${NAME} sync failed (${safeMessage(e)}); fix it, then sync again.` }] });

export async function syncLocked(opts: SyncOptions, deps: SyncDeps, device: Device): Promise<SyncResult> {
  try {
    return await runSync(context(opts, deps), device);
  } catch (e) {
    return failed(opts.quiet, e);
  } finally {
    clearIndexViews();
  }
}

async function runSync(ctx: Ctx, device: Device): Promise<SyncResult> {
  const out = emptyResult(ctx.opts.quiet);
  const notes: Unchanged[] = [];
  const captureConflicts: { item: string; scope: string }[] = [];
  const renderNeeds: NeedsYou[] = [];
  const touched = new Set<string>();
  let captured = false;
  const stopped = () => ctx.deps.signal?.aborted === true;
  const stage = async <T>(name: Stage, fn: () => Promise<T>): Promise<T | undefined> => {
    if (stopped()) return undefined;
    try {
      const v = await fn();
      if (out.stages[name] === "not_run") out.stages[name] = "done";
      return v;
    } catch (e) {
      out.stages[name] = "failed";
      out.needsYou.push({ reason_code: `${name}_failed`, action: `The ${name} step failed (${safeMessage(e)}); fix it, then sync again.` });
      return undefined;
    }
  };

  const repo = device.repo;
  const policyFile = join(repo, POLICY_FILE);

  if (stopped()) return finish(ctx, device, out, notes, undefined, false, "watcher_stopped");
  let state: State;
  try {
    state = loadState();
    if (ctx.opts.restore) clearRemoved(state, ctx.opts.restore.names, ctx.opts.restore.kinds);
  } catch (e) {
    out.needsYou.push({ reason_code: "state_unreadable", action: `Could not read the ownership state (${safeMessage(e)}); fix it, then sync again.` });
    return finish(ctx, device, out, notes, undefined, false, "state_unreadable");
  }
  const headBefore = await git(repo, ["rev-parse", "HEAD"]);
  let pulled = await stage("pull", () => pull(repo, { signal: ctx.deps.signal }));
  if (stopped()) {
    if (pulled?.state === "offline" || pulled?.state === "fetch_failed") out.stages.pull = "failed";
    return finish(ctx, device, out, notes, pulled?.state, false, "watcher_stopped");
  }
  type DirtyOutcome = "none" | "committed" | "own_failed" | "skill_failed" | "settling" | "nested" | "user";
  let dirtyOutcome: DirtyOutcome = "none";
  let settlingItems: string[] = [];
  if (pulled?.state === "dirty") {
    const own = await pendingOwnEdits(repo, state);
    if (own) {
      if (await commitOwnEdits(device, out, state, own, { push: false })) {
        dirtyOutcome = "committed";
        pulled = await stage("pull", () => pull(repo, { signal: ctx.deps.signal }));
      } else {
        dirtyOutcome = "own_failed";
      }
    } else {
      const scan = await inspectSkillEdits(repo, ctx.now(), true);
      for (const rel of scan.nested) storeNote(out, nestedNeedsYou(rel));
      if (scan.kind === "ready") {
        if (await commitSkillEdits(device, out, ctx.now(), { settle: false, push: false })) {
          dirtyOutcome = "committed";
          pulled = await stage("pull", () => pull(repo, { signal: ctx.deps.signal }));
        } else {
          dirtyOutcome = "skill_failed";
        }
      } else if (scan.kind === "settling") {
        dirtyOutcome = "settling";
        settlingItems = scan.items;
      } else if (scan.kind === "nested") {
        dirtyOutcome = "nested";
      } else {
        dirtyOutcome = "user";
      }
    }
  }
  const pullState = pulled?.state;
  if (stopped()) return finish(ctx, device, out, notes, pullState, false, "watcher_stopped");
  if (pullState && pullState !== "dirty") storeNote(out, clearOwnEdits(state));
  if (pullState === "ok" || pullState === "ahead") {
    const up = headBefore === pulled?.caughtUpAt ? null : await upstreamRef(repo);
    if (headBefore && up && (await git(repo, ["merge-base", "--is-ancestor", up, "HEAD"])) !== null) {
      out.counts.pulled_commits = await countRange(repo, [`${headBefore}..${up}`]);
      if (out.counts.pulled_commits) out.needsYou.push(...(await droppedFollows(repo, headBefore, up)));
    }
  } else if (pullState) {
    out.stages.pull = pullState === "offline" || pullState === "fetch_failed" ? "failed" : "not_run";
    if (pullState === "offline") notes.push(note("pull_offline", `Could not reach the remote; rendered from the local ${POLICY_FILE}`));
    if (pullState === "fetch_failed") out.needsYou.push(fetchFailureAction(pulled?.detail, repo, "sync again"));
    if (pullState === "dirty") {
      if (dirtyOutcome === "settling") {
        notes.push(note("skill_edits_settling", `Edits to ${settlingItems.join(", ")} are still settling; ${NAME} rendered from the local file and will commit them once untouched for a minute`));
      } else if (dirtyOutcome === "user" || dirtyOutcome === "committed") {
        out.needsYou.push({ reason_code: "dirty_clone", action: `Commit or move your local changes in ${repo}; ${NAME} rendered from the local file and did not pull or push.` });
      }
    }
    if (pullState === "diverged") out.needsYou.push({ reason_code: "diverged_clone", action: `Reconcile the branches in ${repo}; ${NAME} rendered from the local file and did not merge or push.` });
    if (pullState === "flagged") out.needsYou.push({ reason_code: "flagged_clone", action: `${flaggedAction(repo, pulled?.files ?? [])}. ${NAME} rendered from the local file and did not pull or push.` });
  }
  let text: string;
  try {
    text = readFileSync(policyFile, "utf8");
  } catch (e) {
    out.needsYou.push({ reason_code: "policy_unreadable", action: `Could not read ${policyFile} (${safeMessage(e)}); fix it, then sync again.` });
    return finish(ctx, device, out, notes, pullState, false, "policy_unreadable");
  }
  let followed: { text: string; moves: PinMove[] } = { text, moves: [] };
  try {
    const refreshed = await refreshSources(text, { signal: ctx.deps.signal });
    out.needsYou.push(...refreshed.needsYou);
    notes.push(...refreshed.notes);
    followed = refreshed;
  } catch (e) {
    out.needsYou.push({ reason_code: "source_fetch_failed", action: `Could not refresh the sources (${safeMessage(e)}); fix it, then sync again.` });
  }
  if (stopped()) return finish(ctx, device, out, notes, pullState, false, "watcher_stopped");
  const { scoped, here, resolved, needsYou: unreadable } = await scopeCheckouts(ctx, device, state, notes);
  out.needsYou.push(...unreadable);
  if (here?.identity) {
    state.keys[`seen:${here.identity}`] = JSON.stringify({ path: here.path, lastSeen: ctx.now().toISOString() });
    storeNote(out, saveState(state));
  }
  const initial = parseWithFallback(repo, text);
  if (!initial.ok) {
    out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${initial.error}); fix it, then sync again.` });
    return finish(ctx, device, out, notes, pullState, false, "policy_invalid");
  }
  let policy = initial.policy;
  let missingSkills = initial.missingSkills;
  if (missingSkills) {
    out.needsYou.push({
      reason_code: "skill_missing",
      action: `${POLICY_FILE} names ${initial.missingNames.map((n) => `skill:${n}`).join(", ")}, which the library does not have. ${NAME} rendered with the last parseable policy and skipped the write stages; pull or fetch that skill, then sync again.`,
    });
  }
  const writable = pullState !== undefined && WRITABLE.includes(pullState) && !missingSkills;
  let registry = loadRegistry(policy, ctx.env);
  let agents = activeAgents(policy).filter((a) => registry[a]);
  let checkouts: Checkout[];
  try {
    checkouts = await discoverCheckouts(scoped, undefined, resolved);
    await warmIndexViews(checkouts.flatMap((c) => c.worktrees), { save: true });
  } catch (e) {
    out.needsYou.push({ reason_code: "discovery_failed", action: `Could not list the checkouts under ${scoped.searchRoots.join(", ")} (${safeMessage(e)}); sync stopped before capture and rendering.` });
    return finish(ctx, device, out, notes, pullState, false, "discovery_failed");
  }
  if (dropReplaced(state, checkouts.flatMap((c) => c.worktrees))) storeNote(out, saveState(state));
  const now = ctx.now();

  let handEdited = false;
  if (writable) {
    const original = text;
    const adopted: string[] = [];
    const written: string[] = [];
    const syncPolicy = (next: string): boolean => {
      const p = parsePolicyAt(repo, next);
      if (p.errors.length) {
        out.needsYou.push({ reason_code: "policy_invalid", action: `${NAME} edits would leave ${POLICY_FILE} invalid (${p.errors[0]!.message}); they were not written. Sync again, or fix the file.` });
        return false;
      }
      policy = p.policy;
      return true;
    };
    const policyChangedOnDisk = (): boolean => {
      let onDisk: string | undefined;
      try {
        onDisk = readFileSync(policyFile, "utf8");
      } catch {}
      if (onDisk === text) return false;
      handEdited = true;
      if (!out.needsYou.some((n) => n.reason_code === "policy_changed_during_sync")) {
        out.needsYou.push({ reason_code: "policy_changed_during_sync", action: `${POLICY_FILE} ${onDisk === undefined ? "changed or could not be read" : "changed"} while ${NAME} was syncing; ${NAME} did not write its edits over yours and skipped rendering, which would use the policy it read earlier. Sync again.` });
      }
      return true;
    };
    // A guard that already reported a mid-sync edit would otherwise be echoed by the refusal it caused.
    const newNeeds = (items: NeedsYou[]) => items.filter((n) => n.reason_code !== "policy_changed_during_sync" || !out.needsYou.some((o) => o.reason_code === n.reason_code));
    const persistPolicy = (next: string): boolean => {
      const p = parsePolicyAt(repo, next);
      if (p.errors.length) {
        out.needsYou.push({ reason_code: "policy_invalid", action: `${NAME} edits would leave ${POLICY_FILE} invalid (${p.errors[0]!.message}); they were not written. Sync again, or fix the file.` });
        return false;
      }
      if (policyChangedOnDisk() || !writeAtomic(policyFile, next, () => !policyChangedOnDisk())) return false;
      text = next;
      policy = p.policy;
      return true;
    };
    let moved: PinMove[] = [];
    if (followed.moves.length) {
      try {
        if (persistPolicy(followed.text)) {
          moved = followed.moves;
          for (const m of followed.moves) {
            const [item, from, to] = [`source:${m.alias}`, m.from.slice(0, 7), m.to.slice(0, 7)];
            out.changed.push({ operation: "source_follow", item, summary: `Moved ${item} from ${from} to ${to}, the head of ${m.ref}` });
            out.effect.push({ item, agent: "all", scope: "user", layer: "source", before: from, after: to, state: "applied" });
          }
        }
      } catch (e) {
        out.needsYou.push({ reason_code: "source_follow_failed", action: `Could not write followed source pins to ${POLICY_FILE} (${safeMessage(e)}); fix it, then sync again.` });
      }
    }
    await stage("intake", async () => {
      if (policyChangedOnDisk()) return;
      if (pullState !== "fetch_failed") {
        const bundled = await ensureBundledSkill(repo, text, ctx, policyChangedOnDisk);
        out.needsYou.push(...newNeeds(bundled.needsYou));
        if (bundled.text !== text) {
          text = bundled.text;
          syncPolicy(text);
        }
        out.changed.push(...bundled.changed);
        if (bundled.changed.some((c) => c.operation === "adopt")) {
          const dir = listLibrary(repo).get(BUNDLED_SKILL);
          if (dir) adopted.push(relative(repo, dir).split(sep).join("/"));
          out.counts.adopted_skills++;
        }
      }
      for (const c of await scanIntake(scoped, registry, now, { state, checkouts })) {
        if (c.kind !== "adopt") {
          if (c.needsYou) out.needsYou.push(c.needsYou);
          continue;
        }
        if (policyChangedOnDisk()) break;
        const r = await adopt(c, repo, text, { now, state, link: { prefer: device.linkKind }, beforeWrite: policyChangedOnDisk });
        if (r.text !== text) {
          text = r.text;
          syncPolicy(text);
        }
        out.changed.push(...r.changed);
        out.needsYou.push(...newNeeds(r.needsYou));
        if (!r.changed.some((x) => x.operation === "adopt")) continue;
        const dir = listLibrary(repo).get(c.name);
        if (dir) adopted.push(relative(repo, dir).split(sep).join("/"));
        out.counts.adopted_skills++;
        for (const agent of c.agents) {
          out.effect.push({ item: `skill:${c.name}`, agent, scope: "user", layer: "source", before: "harness folder", after: "library link", state: "applied" });
        }
      }
    });

    await stage("capture", async () => {
      const draft = structuredClone(state);
      const cap = await capture(scoped, text, { state: draft, env: ctx.env, checkouts, getSecret: ctx.getSecret, setSecret: ctx.setSecret, repairCodexRegion: true });
      out.needsYou.push(...cap.needsYou);
      for (const c of cap.conflicts) {
        const { reason_code, action, ...conflict } = c;
        captureConflicts.push({ item: c.item, scope: c.scope });
        out.needsYou.push({ reason_code, agent: c.agent, scope: c.scope, action, conflict });
        if (reason_code !== "definition_conflict") continue;
        const harness = `${c.field}=${c.harness_value}`;
        out.effect.push({ item: c.item, agent: c.agent, scope: c.scope, layer: "config", before: harness, after: harness, state: "unchanged" });
        notes.push(note("definition_conflict", `${POLICY_FILE} defines ${c.field}=${c.policy_value}. The ${agentLabel(c.agent)} config defines ${harness}. ${NAME} kept both files`));
      }
      if (cap.refused) return;
      const afterCapture = parsePolicyAt(repo, cap.text);
      const inventory = readInventories(repo)[device.device];
      const native = captureNative(cap.text, afterCapture.errors.length ? policy : afterCapture.policy, draft, ctx.env, inventory);
      if (native.text !== text && !persistPolicy(native.text)) return;
      Object.assign(state, { links: draft.links, keys: draft.keys, hashes: draft.hashes });
      storeNote(out, saveState(state));
      out.changed.push(...cap.changes, ...native.changes);
      out.effect.push(...cap.effects, ...native.effects);
      out.counts.captured_changes = cap.changes.length + native.changes.length;
      captured = true;
    });

    await stage("external", async () => {
      const current = parsePolicyAt(repo, text);
      if (current.errors.length) return;
      const inventories = readInventories(repo);
      const previous = inventories[device.device]?.external ?? {};
      const elsewhere = new Set(Object.entries(inventories).filter(([d]) => d !== device.device)
        .flatMap(([, i]) => Object.entries(i.external ?? {}).filter(([k]) => k.startsWith("repo-skills:")).flatMap(([, e]) => e.provides)));
      const { managed, aliases } = sourcePlugins(current.policy, state, ctx.env);
      const kept: string[] = [];
      const inv = await discoverInventory(scoped, {
        env: ctx.env, run: ctx.run, checkouts, previous, previousPlugins: inventories[device.device]?.plugins, managedSettingsFile: ctx.managedSettingsFile, managedPlugins: managed, sourceAliases: aliases, now, ownedItems: (file) => ownedItems(state, file),
        policySkills: (current.policy.repoOnly ?? []).filter((i) => i.startsWith("skill:") && !elsewhere.has(i)).map((i) => i.slice(6)), onKept: (n) => kept.push(n),
      });
      for (const n of new Set(kept)) {
        out.needsYou.push({ reason_code: "repo_skill_gone", action: `No checkout on this device ships skill:${n} any more, but the policy still has an entry for it. Run ${NAME} revoke skill:${n} to remove it.` });
      }
      if (writeInventory(repo, inv)) written.push(inventoryFile(device.device));
      if (current.policy.dashboard && recordDeviceToken(repo, device.device, readOrCreateToken())) written.push(deviceTokenFile(device.device));
      const next = stripExternal(text);
      if (next === text || !persistPolicy(next)) return;
      notes.push(note("external_moved", `${POLICY_FILE} had an [external] section from an older ${NAME} build. ${NAME} removed it; each device records what it observes in ${DEVICES_DIR}/<device>.toml`));
    });

    const ignore = (() => {
      try {
        return ensureIgnore(repo) ? [".gitignore"] : [];
      } catch {
        return [];
      }
    })();
    if (text !== original) policyChangedOnDisk();
    const policyWritten = text !== original && !handEdited;
    const wrote = [...(policyWritten ? [POLICY_FILE] : []), ...adopted, ...ignore, ...written];
    if (wrote.length) {
      try {
        recordOwnEdits(repo, state, policyWritten, adopted, [...ignore, ...written], moved);
        storeNote(out, saveState(state));
      } catch (e) {
        out.needsYou.push(uncommitted(repo, wrote, e));
      }
    }
    let pushed: PushResult | undefined;
    if (parsePolicyAt(repo, text).errors.length) {
      out.stages.commit = "failed";
      out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} is invalid; nothing was committed. Fix the file, then sync again.` });
    } else {
      pushed = await stage("commit", () => commitStage(ctx, device, out, notes, state, wrote));
    }
    if (pushed?.integrated) {
      const { before, onto } = pushed.integrated;
      if ((await git(repo, ["merge-base", "--is-ancestor", onto, "HEAD"])) !== null) {
        const extra = await countRange(repo, [`${before}..${onto}`]);
        out.counts.pulled_commits += extra;
        if (extra) out.needsYou.push(...(await droppedFollows(repo, before, onto)));
      }
      try {
        text = readFileSync(policyFile, "utf8");
      } catch (e) {
        out.needsYou.push({ reason_code: "policy_unreadable", action: `Could not read ${policyFile} (${safeMessage(e)}); fix it, then sync again.` });
        return finish(ctx, device, out, notes, pullState, false, "policy_unreadable");
      }
      if (!stopped()) {
        try {
          const refreshed = await refreshSources(text, { follow: false, signal: ctx.deps.signal });
          for (const n of refreshed.needsYou) storeNote(out, n);
          for (const u of refreshed.notes) {
            if (!notes.some((x) => x.reason_code === u.reason_code && x.reason === u.reason)) notes.push(u);
          }
        } catch (e) {
          storeNote(out, { reason_code: "source_fetch_failed", action: `Could not refresh the sources (${safeMessage(e)}); fix it, then sync again.` });
        }
      }
      const reparsed = parseWithFallback(repo, text);
      if (!reparsed.ok) {
        out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${reparsed.error}); fix it, then sync again.` });
        return finish(ctx, device, out, notes, pullState, false, "policy_invalid");
      }
      policy = reparsed.policy;
      if (reparsed.missingSkills) {
        missingSkills = true;
        out.needsYou.push({
          reason_code: "skill_missing",
          action: `${POLICY_FILE} names ${reparsed.missingNames.map((n) => `skill:${n}`).join(", ")}, which the library does not have. ${NAME} rendered with the last parseable policy and skipped the write stages; pull or fetch that skill, then sync again.`,
        });
      }
      const droppedMoves = new Set(moved.filter((m) => policy.sources[m.alias]?.pin !== m.to).map((m) => `source:${m.alias}`));
      if (droppedMoves.size) {
        out.changed = out.changed.filter((c) => !(c.operation === "source_follow" && droppedMoves.has(c.item)));
        out.effect = out.effect.filter((e) => !(e.layer === "source" && droppedMoves.has(e.item)));
      }
      registry = loadRegistry(policy, ctx.env);
      agents = activeAgents(policy).filter((a) => registry[a]);
    }
  } else {
    for (const s of ["intake", "capture", "external", "commit"] as Stage[]) out.stages[s] = "not_run";
  }

  // The render below reads the policy parsed at the start of the run, which predates the hand edit; the next sync renders from the user's file.
  if (handEdited) return finish(ctx, device, out, notes, pullState, false, "policy_changed_during_sync");

  if (stopped()) return finish(ctx, device, out, notes, pullState, false, "watcher_stopped");
  if (triggersOf(device).gitHooks) {
    try {
      const rooted = scoped === device ? checkouts : await discoverCheckouts(device, undefined, checkouts);
      renderNeeds.push(...await ensureGitHooks(checkouts.filter((c) => rooted.some((r) => r.path === c.path)).map((c) => c.path), ctx.launch));
    } catch (e) {
      renderNeeds.push({ reason_code: "git_hook_failed", action: `Could not check the ${NAME} post-checkout hooks (${safeMessage(e)}); run ${NAME} install-device again.` });
    }
  }

  const legacy = await removeSessionHooks(registry, state);
  if (legacy.changed.length) {
    out.changed.push(...legacy.changed);
    storeNote(out, saveState(state));
  }
  renderNeeds.push(...legacy.needsYou);

  out.stages.render = "done";
  const keep = hereFilter(registry, agents, ctx.opts.scope, here);
  const plannerScope = { scope: ctx.opts.scope, checkouts };
  const unit = async (agent: string, fn: () => Promise<void>, destination = `agent:${agent}`) => {
    try {
      await fn();
    } catch (e) {
      out.stages.render = "failed";
      renderNeeds.push({ reason_code: "render_failed", agent, action: `Rendering for ${agent} failed (${safeMessage(e)}); its last good state was kept. Fix it, then sync again.` });
      out.render.push({ destination, agent, scope: "unknown", layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "render_failed" });
    }
  };

  // Overlays in checkouts this sync renders; a gone worktree's record is dropped whatever the scope.
  const rendered = (wt: string) => checkouts.some((c) => c.worktrees.includes(wt));
  await unit("all", async () => {
    const pre = await preflightOverlays(state, rendered, {
      worktrees: checkouts.flatMap((c) => c.worktrees),
      exact: () => exactLost(policy, scoped, checkouts, state, ctx.env),
    });
    renderNeeds.push(...pre.needsYou);
    notes.push(...pre.unchanged);
    storeNote(out, saveState(state));
  }, "overlays");

  const plugins = pluginStates(policy, scoped, state, ctx.env);
  await unit("all", async () => {
    const plan = await planLinks(policy, scoped, plannerScope, state, ctx.env, plugins);
    const actions = plan.actions.filter(keep.link);
    const before = { ...state.links };
    const res = await applyLinks(actions, state, { prefer: device.linkKind });
    renderNeeds.push(...plan.needsYou, ...res.needsYou);
    notes.push(...plan.unchanged, ...res.unchanged);
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      const item = `skill:${a.skill}`;
      const co = checkouts.find((c) => c.worktrees.some((w) => inside(w, a.path)));
      const scope = a.kind === "link" ? a.scope : co ? `repo:${co.identity ?? co.path}` : "user";
      const agentsAt = a.kind === "link" ? a.agents : readersOf(registry, agents, dirname(a.path));
      const failed = res.needsYou.find((n) => n.action.includes(a.path));
      if (a.kind === "link" && state.links[a.path] === a.target && before[a.path] !== a.target) {
        touched.add(a.path);
        for (const agent of a.agents) {
          out.effect.push({ item, agent, scope: a.scope, layer: "config", before: "absent", after: "linked", state: "applied" });
          out.render.push({ destination: a.path, agent, scope: a.scope, item, layer: "config", before: "absent", after: "linked", state: "applied" });
        }
      } else if (a.kind === "unlink" && before[a.path] !== undefined && state.links[a.path] === undefined && res.changed.some((c) => c.operation === "unlink" && c.item === item)) {
        touched.add(a.path);
        for (const agent of agentsAt) {
          out.effect.push({ item, agent, scope, layer: "config", before: "linked", after: "absent", state: "applied" });
          out.render.push({ destination: a.path, agent, scope, item, layer: "config", before: "linked", after: "absent", state: "applied" });
        }
      } else {
        const at = a.kind === "link" ? (before[a.path] !== undefined ? "linked" : "absent") : "linked";
        for (const agent of agentsAt.length ? agentsAt : ["all"]) {
          out.render.push({ destination: a.path, agent, scope, item, layer: "config", before: at, after: at, state: failed ? "failed" : "unchanged", ...(failed ? { reason_code: failed.reason_code } : {}) });
        }
      }
    }
    out.changed.push(...res.changed);
  });

  // a manifest names a user-scope folder, so like user-scope placement it changes only in a full sync
  if (ctx.opts.scope === "all") {
    await unit("all", async () => {
      const res = await renderSkillManifests(registry, agents, state);
      renderNeeds.push(...res.needsYou);
      out.changed.push(...res.changed);
    }, "skill-manifests");
  }

  await unit("all", async () => {
    const plan = planNative(policy, state, ctx.env);
    renderNeeds.push(...plan.needsYou);
    if (!plan.actions.length) return;
    const res = await applyNative(plan.actions, state, ctx.run, ctx.env);
    storeNote(out, saveState(state));
    renderNeeds.push(...res.needsYou);
    out.changed.push(...res.changed);
    out.effect.push(...res.effects);
    for (const a of plan.actions) {
      const destination = `native:${a.agent}:${a.alias}`;
      const failed = res.needsYou.find((n) => n.agent === a.agent && n.action.includes(`source:${a.alias}`));
      const effect = res.effects.find((e) => e.agent === a.agent && e.item === `source:${a.alias}`);
      if (failed) {
        out.render.push({ destination, agent: a.agent, scope: "user", item: `source:${a.alias}`, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: failed.reason_code });
      } else if (effect) {
        touched.add(destination);
        out.render.push({ destination, agent: a.agent, scope: "user", item: `source:${a.alias}`, layer: "config", before: effect.before, after: effect.after, state: "applied" });
      }
    }
  });

  await unit("all", async () => {
    const owned = Object.entries(state.keys).flatMap(([k, v]) => {
      const alias = /^native:([^:]+):/.exec(k)?.[1];
      const pin = alias ? ownedPin(v) : undefined;
      return alias && pin ? [pinTree(alias, pin)] : [];
    });
    for (const [alias, def] of Object.entries(policy.sources)) {
      const current = pinTree(alias, def.pin);
      await pruneTrees(alias, (tree) => tree === current || owned.includes(tree) || Object.values(state.links).some((t) => inside(tree, t)));
    }
  });

  // user-scope settings, like user-scope placement, change only in a full sync
  for (const a of ctx.opts.scope === "all" ? planUserOverrides(policy, state, ctx.env) : []) {
    await unit(a.agent, async () => {
      const res = await applyOverrides([a], state);
      renderNeeds.push(...res.needsYou);
      out.changed.push(...res.changed);
      for (const o of res.outcomes) {
        if (o.state === "failed") {
          out.render.push({ destination: a.file, agent: a.agent, scope: "user", layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: o.reason_code });
          continue;
        }
        touched.add(a.file);
        out.effect.push({ item: o.item, agent: a.agent, scope: "user", layer: "config", before: o.before, after: o.after, state: "applied" });
        out.render.push({ destination: a.file, agent: a.agent, scope: "user", item: o.item, layer: "config", before: o.before, after: o.after, state: "applied" });
      }
    }, a.file);
  }

  for (const co of checkouts) {
    await unit("all", async () => {
      const plan = await planOverrides(policy, scoped, co, state, ctx.env, plugins);
      renderNeeds.push(...plan.needsYou);
      notes.push(...plan.unchanged);
      const excludes = plan.actions.filter((a): a is ExcludeAction => a.kind === "exclude");
      for (const a of plan.actions.filter((x): x is Exclude<OverrideAction, ExcludeAction> => x.kind !== "exclude")) {
        const agent = a.kind === "codex" ? "codex" : agents.find((id) => [registry[id]!.hideRepoCopy?.file, registry[id]!.skillHide?.file].some((f) => f && a.file.endsWith(`${sep}${normalize(f)}`))) ?? "all";
        await unit(agent, async () => {
          const res = await applyOverrides([a, ...excludes], state);
          renderNeeds.push(...res.needsYou);
          notes.push(...res.unchanged);
          out.changed.push(...res.changed);
          if (res.changed.length) touched.add(a.file);
          const scope = `repo:${co.identity ?? co.path}`;
          const failed = res.needsYou.find((n) => WRITE_FAILURES.has(n.reason_code));
          if (failed) {
            out.render.push({ destination: a.file, agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: failed.reason_code });
            return;
          }
          if (!res.changed.length) {
            out.render.push({ destination: a.file, agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "unchanged" });
            return;
          }
          for (const o of res.outcomes.filter((x) => x.state === "applied")) {
            out.effect.push({ item: o.item, agent, scope, layer: "config", before: o.before, after: o.after, state: "applied" });
            out.render.push({ destination: a.file, agent, scope, item: o.item, layer: "config", before: o.before, after: o.after, state: "applied" });
          }
        }, a.file);
      }
    });
  }

  await unit("all", async () => {
    const plan = await planMcp(policy, scoped, plannerScope, state, { env: ctx.env, getSecret: ctx.getSecret, hold: !captured });
    if (plan.drop.length) storeNote(out, saveState(state));
    renderNeeds.push(...plan.needsYou);
    notes.push(...plan.unchanged.filter((u) => u.reason_code !== "in_sync"));
    const actions = plan.actions.filter(keep.mcp);
    const excludes = actions.filter((a): a is ExcludeAction => a.kind === "exclude");
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      const agent = mcpOwner(registry, agents, a);
      await unit(agent, async () => {
        const mine = a.kind === "connectors" ? [] : excludes.filter((x) => x.worktrees.some((w) => a.kind !== "claude" && inside(w, a.file)));
        const res = await applyMcp([a, ...mine], state, { run: ctx.run, hold: !captured });
        renderNeeds.push(...res.needsYou);
        notes.push(...res.unchanged);
        out.changed.push(...res.changed);
        const destination = a.kind === "connectors" ? "claude:connectors" : a.kind === "claude" ? `claude:${a.cwd ?? "user"}` : a.file;
        if (res.changed.length) touched.add(destination);
        const scope = a.kind === "connectors" ? "user" : a.scope;
        const failed = res.needsYou.find((n) => n.action.includes(destination) || (a.kind === "claude" && n.reason_code !== "pi_approval" && n.scope === a.scope));
        if (failed) {
          out.render.push({ destination, agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: failed.reason_code });
        } else if (!res.changed.length) {
          out.render.push({ destination, agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "unchanged" });
        }
        for (const c of res.changed) {
          const [before, after] = a.kind === "connectors" ? (c.operation === "connectors_off" ? ["on", "off"] : ["off", "on"]) : mcpEffect(c.operation);
          out.effect.push({ item: c.item, agent, scope, layer: "config", before, after, state: "applied" });
          if (!failed) out.render.push({ destination, agent, scope, item: c.item, layer: "config", before, after, state: "applied" });
          if (agent === "pi" && scope.startsWith("repo:") && c.operation === "mcp_add" && a.kind !== "connectors" && a.kind !== "claude") {
            renderNeeds.push({ reason_code: "pi_approval", agent: "pi", scope, action: `Pi asks once before it starts ${c.item} from ${a.file}; approve it once in Pi in that repo.` });
          }
        }
      }, a.kind === "connectors" ? "claude:connectors" : a.kind === "claude" ? `claude:${a.cwd ?? "user"}` : a.file);
    }
  });

  // user-scope files, like the user-scope settings above, change only in a full sync
  if (ctx.opts.scope === "all") {
    await unit("all", async () => {
      const res = await renderManagedHooks({ policy, registry, agents, state, launch: ctx.launch, library: repo, platform: ctx.deps.platform });
      storeNote(out, saveState(state));
      renderNeeds.push(...res.needsYou);
      notes.push(...res.unchanged);
      out.changed.push(...res.changed);
      const labels: Record<HookChange | "unchanged", [string, string]> = { added: ["absent", "on"], updated: ["on", "on"], removed: ["on", "absent"], unchanged: ["on", "on"] };
      for (const o of res.outcomes) {
        const item = `hook:${o.name}`;
        if (o.kind === "failed") {
          out.render.push({ destination: o.file, agent: o.agent, scope: "user", item, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "agent_hook_failed" });
          continue;
        }
        const [before, after] = labels[o.kind];
        if (o.kind === "unchanged") {
          out.render.push({ destination: o.file, agent: o.agent, scope: "user", item, layer: "config", before, after, state: "unchanged" });
          continue;
        }
        touched.add(o.file);
        out.effect.push({ item, agent: o.agent, scope: "user", layer: "config", before, after, state: "applied" });
        out.render.push({ destination: o.file, agent: o.agent, scope: "user", item, layer: "config", before, after, state: "applied" });
      }
    }, "hooks");
  }

  await unit("all", async () => {
    for (const checkout of [null, ...checkouts]) {
      const plan = await planPlugins({ policy, inventory: plugins.inventory, registry, agents, state, checkout, env: ctx.env });
      renderNeeds.push(...plan.needsYou);
      notes.push(...plan.unchanged);
      if (!plan.actions.length) continue;
      const res = await applyOverrides(plan.actions, state);
      renderNeeds.push(...res.needsYou);
      notes.push(...res.unchanged);
      out.changed.push(...res.changed);
      for (const o of res.outcomes) {
        if (o.state === "failed") {
          out.render.push({ destination: o.file ?? "", agent: o.agent, scope: o.scope, layer: "config", before: o.before, after: o.after, state: "failed", reason_code: o.reason_code });
          continue;
        }
        touched.add(o.file!);
        out.effect.push({ item: o.item, agent: o.agent, scope: o.scope, layer: "config", before: o.before, after: o.after, state: "applied" });
        out.render.push({ destination: o.file!, agent: o.agent, scope: o.scope, item: o.item, layer: "config", before: o.before, after: o.after, state: "applied" });
      }
    }
  });

  await unit("all", async () => {
    const end = await settleOverlays(state, rendered, {
      unread: unreadOverlay(registry, agents, checkouts, ctx.env),
      outside: ctx.opts.scope === "all",
    });
    renderNeeds.push(...end.needsYou);
    notes.push(...end.unchanged);
    storeNote(out, saveState(state));
  }, "overlays");

  const conflicted = (n: NeedsYou) =>
    DEDUPED.has(n.reason_code) && captureConflicts.some((c) => c.scope === n.scope && mentions(n.action, c.item));
  const keptNeeds = renderNeeds.filter((n) => !conflicted(n));
  out.needsYou.push(...keptNeeds);
  if (out.render.some((o) => o.state === "failed" && !DEDUPED.has(o.reason_code ?? ""))) {
    out.stages.render = "failed";
  }
  out.counts.rendered_files = touched.size;
  const renderClean =
    out.stages.render === "done" &&
    !out.render.some((o) => o.state === "failed") &&
    !keptNeeds.some((n) => n.reason_code !== "pi_approval") &&
    !missingSkills;
  return finish(ctx, device, out, notes, pullState, renderClean, missingSkills ? "skill_missing" : undefined);
}

type ParsedPolicy =
  | { ok: true; policy: Policy; missingSkills: boolean; missingNames: string[] }
  | { ok: false; error: string };

function parseWithFallback(repo: string, text: string): ParsedPolicy {
  const parsed = parsePolicyAt(repo, text);
  if (!parsed.errors.length) return { ok: true, policy: parsed.policy, missingSkills: false, missingNames: [] };
  // A rule naming a skill the remote has but this clone lacks must not stop render everywhere.
  const names = parsed.errors.map((e) => e.unknownSkill).filter((n): n is string => !!n);
  const fallback = names.length === parsed.errors.length ? parsePolicyAt(repo, text, names) : null;
  if (!fallback || fallback.errors.length) return { ok: false, error: parsed.errors[0]!.message };
  return { ok: true, policy: fallback.policy, missingSkills: true, missingNames: names };
}

function ownedPin(value: string): string | undefined {
  try {
    const pin = (JSON.parse(value) as { pin?: unknown }).pin;
    return typeof pin === "string" ? pin : undefined;
  } catch {
    return undefined;
  }
}

const OWN_EDITS = "sync:uncommitted";
// The follow moves inside the recorded edits, so the commit that finally takes them can say which pin changes were automatic.
const OWN_MOVES = "sync:follow-moves";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (text: string, item: string) => new RegExp(`(^|[\\s(])${escapeRe(item)}(?=$|[\\s.,;:)])`).test(text);

type OwnEdits = Record<string, string>;

function readOwnEdits(state: State): OwnEdits | null {
  try {
    return state.keys[OWN_EDITS] ? (JSON.parse(state.keys[OWN_EDITS]) as OwnEdits) : null;
  } catch {
    return null;
  }
}

const blob = (body: Buffer) => createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");

// Mode and git blob id of what is at rel now: what git would stage for it.
function entryId(repo: string, rel: string): string {
  const p = join(repo, ...rel.split("/"));
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return `120000:${blob(Buffer.from(readlinkSync(p)))}`;
  if (!st.isFile()) throw new Error(`${rel} is not a file`);
  return `${st.mode & 0o111 ? "100755" : "100644"}:${blob(readFileSync(p))}`;
}

function filesUnder(repo: string, rel: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(repo, ...rel.split("/")), { withFileTypes: true })) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...filesUnder(repo, child));
    else out.push(child);
  }
  return out;
}

function readOwnMoves(state: State): FollowMove[] {
  try {
    return state.keys[OWN_MOVES] ? (JSON.parse(state.keys[OWN_MOVES]) as FollowMove[]) : [];
  } catch {
    return [];
  }
}

export function recordOwnEdits(repo: string, state: State, policyWritten: boolean, adopted: string[], files: string[] = [], moves: FollowMove[] = []) {
  const rec: OwnEdits = { ...readOwnEdits(state) };
  const paths = [...(policyWritten ? [POLICY_FILE] : []), ...files, ...adopted.flatMap((f) => filesUnder(repo, f))];
  for (const rel of paths) rec[rel] = entryId(repo, rel);
  state.keys[OWN_EDITS] = JSON.stringify(rec);
  if (moves.length) state.keys[OWN_MOVES] = JSON.stringify(mergeMoves(readOwnMoves(state), moves.map(({ alias, from, to }) => ({ alias, from, to }))));
}

function clearOwnEdits(state: State): NeedsYou | null {
  if (state.keys[OWN_EDITS] === undefined) return null;
  delete state.keys[OWN_EDITS];
  delete state.keys[OWN_MOVES];
  return saveState(state);
}

// The dirty paths, when each one is a file a previous sync wrote and is byte- and mode-identical to it.
export async function pendingOwnEdits(repo: string, state: State): Promise<string[] | null> {
  const rec = readOwnEdits(state);
  if (!rec) return null;
  const paths = await dirtyPaths(repo).catch(() => []);
  if (!paths.length) return null;
  try {
    return paths.every((p) => rec[p] !== undefined && entryId(repo, p) === rec[p]) ? paths : null;
  } catch {
    return null;
  }
}

export function uncommitted(repo: string, paths: string[], e?: unknown): NeedsYou {
  const why = e === undefined ? "" : e instanceof Error ? e.message : String(e);
  const fix = /identity|user\.(name|email)/i.test(why) ? `set git user.name and user.email in ${repo}, and the next sync commits them` : `the next ${NAME} sync commits them`;
  return {
    reason_code: "uncommitted_sync_edits",
    action: `${NAME} wrote ${paths.join(", ") || POLICY_FILE} in ${repo} and has not committed them${why ? ` (${why})` : ""}; ${fix}.`,
  };
}

function skillUncommitted(repo: string, items: string[], e: unknown): NeedsYou {
  const why = e instanceof Error ? e.message : String(e);
  const fix = /identity|user\.(name|email)/i.test(why) ? `set git user.name and user.email in ${repo}, and the next sync commits them` : `the next ${NAME} sync commits them`;
  return {
    reason_code: "uncommitted_sync_edits",
    action: `Could not commit your edits to ${items.join(", ")} in ${repo}${why ? ` (${why})` : ""}; ${fix}.`,
  };
}

async function commitOwnEdits(device: Device, out: SyncResult, state: State, paths: string[], opts: { push?: boolean } = {}): Promise<boolean> {
  const repo = device.repo;
  if (parsePolicyAt(repo, readFileSync(join(repo, POLICY_FILE), "utf8")).errors.length) {
    out.needsYou.push(uncommitted(repo, paths, new Error(`${POLICY_FILE} is invalid`)));
    return false;
  }
  const message = withMoves(`${SYNC_SUBJECT}${device.device}: commit earlier sync edits`, readOwnMoves(state));
  try {
    if (opts.push === false) {
      const res = await commitLocal(repo, message, paths);
      storeNote(out, clearOwnEdits(state));
      out.commit = res.commit;
      out.pushed = false;
      return true;
    }
    const res = await commitAndPush(repo, message, paths);
    storeNote(out, clearOwnEdits(state));
    out.commit = res.commit;
    out.pushed = res.pushed;
    if (res.pushed) out.counts.pushed_commits += res.pushedCommits ?? 1;
    return true;
  } catch (e) {
    out.needsYou.push(uncommitted(repo, paths, e));
    return false;
  }
}

// R40: dirty paths confined to library skill folders untouched for the settle time are the user's skill edits.
export interface SkillCommitTarget {
  changed: Change[];
  needsYou: NeedsYou[];
  commit?: string;
  pushed?: boolean;
  counts?: SyncCounts;
}

export interface SkillCommitOptions {
  // A4: a command run with the user present commits library edits without R40's settle wait.
  settle?: boolean;
  // False when runSync commits locally before pulling so commitStage owns the single push.
  push?: boolean;
}

export type SkillEditsInspection =
  | { kind: "none"; nested: string[] }
  | { kind: "nested"; nested: string[] }
  | { kind: "settling"; items: string[]; paths: string[]; nested: string[] }
  | { kind: "ready"; items: string[]; paths: string[]; nested: string[] };

// Library folders that are themselves git clones: staging them would record a bare gitlink.
function nestedLibraryFolders(repo: string): string[] {
  return [...listLibrary(repo).values()]
    .filter((dir) => existsSync(join(dir, ".git")))
    .map((dir) => relative(repo, dir).split(sep).join("/"));
}

export const nestedNeedsYou = (rel: string): NeedsYou => ({
  reason_code: "intake_nested_repo",
  action: `${join(rel, ".git")} is inside the library, so ${NAME} left ${rel} out of the commit. Remove ${join(rel, ".git")} and sync again; a nested clone is pushed as an empty folder.`,
});

export async function inspectSkillEdits(repo: string, now: Date, settle = true): Promise<SkillEditsInspection> {
  const rel = (dir: string) => relative(repo, dir).split(sep).join("/");
  const folders = [
    ...[...listLibrary(repo)].map(([name, dir]) => [`skill:${name}`, rel(dir)] as const),
    ...[...listHooks(repo)].map(([name, dir]) => [`hook:${name}`, rel(dir)] as const),
  ];
  const nested = nestedLibraryFolders(repo);
  const paths = await dirtyPaths(repo).catch(() => []);
  const inNested = (p: string) => nested.some((rel) => p === rel || p === `${rel}/` || p.startsWith(`${rel}/`));
  if (paths.length > 0 && paths.every(inNested)) return { kind: "nested", nested };
  const hit = new Map<string, string>();
  for (const p of paths) {
    const f = folders.find(([, rel]) => p.startsWith(`${rel}/`));
    if (!f || p.endsWith("/")) return { kind: "none", nested };
    if (nested.includes(f[1])) return { kind: "none", nested };
    try {
      if (!lstatSync(join(repo, ...p.split("/"))).isFile()) return { kind: "none", nested };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "none", nested };
    }
    hit.set(f[0], f[1]);
  }
  if (!hit.size) return { kind: "none", nested };
  const items = [...hit.keys()].sort();
  if (settle) {
    for (const rel of hit.values()) {
      if (!(await settled(join(repo, ...rel.split("/")), now, EDIT_SETTLE_MS))) {
        return { kind: "settling", items, paths, nested };
      }
    }
  }
  return { kind: "ready", items, paths, nested };
}

export async function commitSkillEdits(
  device: Device, out: SkillCommitTarget, now: Date, opts: SkillCommitOptions = {},
): Promise<boolean> {
  const repo = device.repo;
  const scan = await inspectSkillEdits(repo, now, opts.settle !== false);
  for (const rel of scan.nested) storeNote(out, nestedNeedsYou(rel));
  if (scan.kind !== "ready") return false;
  const message = `${SYNC_SUBJECT}${device.device}: commit edits to ${scan.items.join(", ")}`;
  try {
    if (opts.push === false) {
      const res = await commitLocal(repo, message, scan.paths);
      out.commit = res.commit;
      out.pushed = false;
    } else {
      const res = await commitAndPush(repo, message, scan.paths);
      out.commit = res.commit;
      out.pushed = res.pushed;
      if (res.pushed && out.counts) out.counts.pushed_commits += res.pushedCommits ?? 1;
    }
    out.changed.push(...scan.items.map((item) => ({ operation: "commit", item, summary: `Committed your edits to ${item}` })));
    return true;
  } catch (e) {
    out.needsYou.push(skillUncommitted(repo, scan.items, e));
    return false;
  }
}

// A4: the command-side form of commitSkillEdits. A present user means no settle wait.
export async function commitSkillEditsNow(device: Device): Promise<"none" | "committed" | NeedsYou> {
  const out: SkillCommitTarget = { changed: [], needsYou: [] };
  const committed = await commitSkillEdits(device, out, new Date(), { settle: false });
  if (committed) return "committed";
  return out.needsYou[0] ?? "none";
}

// Stages only what this run wrote: an edit that lands in the library while the sync runs is the user's, and
// commitSkillEdits commits it once it has settled.
async function commitStage(ctx: Ctx, device: Device, out: SyncResult, notes: Unchanged[], state: State, wrote: string[]): Promise<PushResult | undefined> {
  const repo = device.repo;
  const nested = nestedLibraryFolders(repo);
  for (const rel of nested) storeNote(out, nestedNeedsYou(rel));
  const paths = [...new Set(wrote)].filter((rel) => !nested.includes(rel));
  const dirty = paths.length > 0 && (await dirtyPaths(repo, ...paths)).length > 0;
  const ahead = await countRange(repo, ["HEAD", "--not", "--remotes"]);
  if (!dirty && ahead === 0) return undefined;
  let res: PushResult;
  try {
    res = await commitAndPush(repo, withMoves(commitMessage(device.device, out.changed), readOwnMoves(state)), paths);
  } catch (e) {
    out.stages.commit = "failed";
    out.needsYou.push(uncommitted(repo, paths, e));
    return undefined;
  }
  storeNote(out, clearOwnEdits(state));
  out.commit = res.commit;
  out.pushed = res.pushed;
  if (res.pushed) {
    out.counts.pushed_commits += res.pushedCommits ?? (ahead + (dirty ? 1 : 0));
    return res;
  }
  out.stages.commit = "failed";
  const short = res.commit.slice(0, 7);
  const kind = classifyRemote(res.reason);
  storeNote(out, appendJournal([{ timestamp: utc(ctx.now()), event: "push_rejected", item: "library", agent: "all", scope: `device:${device.device}`, layer: "git", before: `local:${short}`, after: `local:${short}`, reason_code: kind }]));
  if (kind === "offline") notes.push(note("push_pending", `Commit ${short} waits for the remote; the next sync pushes it`));
  else {
    out.needsYou = out.needsYou.filter((n) => n.reason_code !== "fetch_failed");
    out.needsYou.push(pushFailureAction(kind, short, res.reason, repo, "sync again"));
  }
  return res;
}

// Commits edits an earlier run wrote but could not commit, when they are the only dirty paths.
export async function commitPendingEdits(device: Device): Promise<"none" | "committed" | NeedsYou> {
  const state = loadState();
  const own = await pendingOwnEdits(device.repo, state);
  if (!own) return "none";
  const out = emptyResult(true);
  return (await commitOwnEdits(device, out, state, own)) ? "committed" : out.needsYou[0] ?? uncommitted(device.repo, own);
}

function changedLine(out: SyncResult): string {
  const s = out.stages;
  const c = out.counts;
  const part = (stage: Stage, done: string, label: string) =>
    s[stage] === "not_run" ? `${label} not run` : s[stage] === "failed" ? `${label} failed` : done;
  const push = out.commit && out.pushed === false
    ? `Created local commit ${out.commit.slice(0, 7)}. ${s.commit === "not_run" ? "Push not run" : "Push failed"}`
    : part("commit", `Pushed ${plural(c.pushed_commits, "commit")}`, "Push");
  return [
    part("pull", `Pulled ${plural(c.pulled_commits, "commit")}`, "Pull"),
    part("intake", `Adopted ${plural(c.adopted_skills, "skill")}`, "Intake"),
    part("capture", `Captured ${plural(c.captured_changes, "change")}`, "Capture"),
    part("render", `Rendered ${plural(c.rendered_files, "file")}`, "Render"),
    push,
  ].join(". ") + ".";
}

async function finish(ctx: Ctx, device: Device, out: SyncResult, notes: Unchanged[], pullState: PullState | undefined, renderClean = false, stopped?: string): Promise<SyncResult> {
  const head = await git(device.repo, ["rev-parse", "--short", "HEAD"]);
  const ts = utc(ctx.now());
  // The pull outcome is in before. A later stage that failed, or the reason the run stopped or skipped its write stages, is named here
  // so a reader can tell a clean run from one that did not finish.
  const failedStage = (["intake", "capture", "external", "commit", "render"] as const).find((s) => out.stages[s] === "failed");
  try {
    const blocked = appendJournal([
      ...out.effect.filter((e) => e.state !== "unchanged").map((e): JournalEvent => ({
        timestamp: ts, event: e.layer === "policy" ? "captured" : "applied", item: e.item, agent: e.agent, scope: e.scope,
        layer: e.layer, before: e.before, after: e.after, reason_code: null,
      })),
      { timestamp: ts, event: "sync", item: "library", agent: "all", scope: `device:${device.device}`, layer: "git", before: pullState ?? "not_run", after: head ?? "", reason_code: failedStage ? `${failedStage}_failed` : stopped ?? null },
    ]);
    storeNote(out, blocked);
    out.stages.journal = blocked ? "failed" : "done";
  } catch (e) {
    out.stages.journal = "failed";
    notes.push(note("journal_failed", `Could not write ${journalFile()} (${safeMessage(e)})`));
  }
  if (out.stages.render === "not_run") {
    for (const n of out.needsYou) {
      if (["dirty_clone", "diverged_clone", "flagged_clone"].includes(n.reason_code)) n.action = n.action.replace("rendered from the local file and did not ", "did not render, ");
    }
    for (const u of notes) {
      if (u.reason_code === "pull_offline") {
        u.reason = u.reason.replace(`rendered from the local ${POLICY_FILE}`, "did not render");
        u.text = `${u.reason}.`;
      } else if (u.reason_code === "skill_edits_settling") {
        u.reason = u.reason.replace("rendered from the local file and will commit", "did not render and will commit");
        u.text = `${u.reason}.`;
      }
    }
  }
  out.status = out.needsYou.some((n) => DEDUPED.has(n.reason_code)) ? "conflict" : out.changed.length ? "applied" : "no_change";
  out.changedText = changedLine(out);
  // Claim a clean check only when the render stage ran cleanly; an early refusal or destination failure checked or left drift.
  out.unchanged = notes.length ? notes : renderClean ? [note("in_sync", `All checked configs match ${POLICY_FILE}`)] : [];
  const only = out.needsYou.length === 1 ? out.needsYou[0]!.conflict : undefined;
  if (only) out.next = [`Resolve the ${only.field} difference, then run ${NAME} sync.`];
  else if (out.needsYou.length) out.next = [`Fix the items under Needs you, then run ${NAME} sync.`];
  return out;
}
