import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DEFAULT_ACTIVE } from "./agents/registry.js";
import { configDir } from "./device.js";
import { failure, gitObjects, GitError, memoGitState, runGit, type GitObjects, type GitOptions, type GitResult } from "./git.js";
import { mergeExclude } from "./gitexclude.js";
import { NAME, POLICY_FILE } from "./name.js";
import { defineItem, setExport, setGroup, setMcpIgnore, setReach, setRepoCopy, writeSource } from "./policy/edit.js";
import { parsePolicy } from "./policy/parse.js";
import { sameReach } from "./policy/reach.js";
import { DEVICES_DIR, parseInventory, repoSkillNamesIn } from "./inventory.js";
import type { HookDef, McpDef, Policy, Reach, SkillSettings, SourceFields } from "./policy/types.js";
import { sourceSkillNames, type PinMove } from "./sources/catalog.js";
import { redactUrl } from "./redact.js";

export type PullState = "ok" | "dirty" | "ahead" | "diverged" | "flagged" | "offline" | "fetch_failed";
export interface PullResult {
  state: PullState;
  caughtUpAt?: string;
  detail?: string;
  // set when state is flagged: files marked skip-worktree or assume-unchanged that the remote changed
  files?: string[];
}
export interface PushResult {
  commit: string;
  pushed: boolean;
  reason?: string;
  pushedCommits?: number;
  integrated?: { before: string; onto: string };
}

const FETCH_TIMEOUT_MS = 15_000;
const PUSH_TIMEOUT_MS = 30_000;

async function must(repo: string, args: string[], opts?: GitOptions): Promise<GitResult> {
  const r = await runGit(repo, args, opts);
  if (r.status !== 0) throw failure(args, r);
  return r;
}

function tracking(repo: string) {
  return memoGitState(repo, "tracking", async () => {
    const up = await runGit(repo, ["rev-parse", "HEAD", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    if (up.status === 0) {
      const [commit, ref] = up.stdout.split(/\r?\n/);
      return { commit, ref, configured: true };
    }
    const branch = (await must(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout;
    const guess = `origin/${branch}`;
    const ref = (await runGit(repo, ["rev-parse", "--verify", "-q", guess])).status === 0 ? guess : null;
    return { commit: undefined, ref, configured: false };
  });
}

export async function upstreamRef(repo: string): Promise<string | null> {
  return (await tracking(repo)).ref ?? null;
}

async function counts(repo: string, ref: string): Promise<{ ahead: number; behind: number }> {
  const out = (await must(repo, ["rev-list", "--left-right", "--count", `HEAD...${ref}`])).stdout;
  const [ahead, behind] = out.split(/\s+/).map(Number);
  return { ahead: ahead ?? 0, behind: behind ?? 0 };
}

// True when the remote branch is at a commit the clone has not fetched; null when the remote cannot be read.
export async function remoteMoved(repo: string): Promise<boolean | null> {
  const ref = await upstreamRef(repo).catch(() => null);
  if (!ref) return null;
  const slash = ref.indexOf("/");
  const [remote, branch] = [ref.slice(0, slash), ref.slice(slash + 1)];
  const listed = await runGit(repo, ["ls-remote", remote, `refs/heads/${branch}`], { timeoutMs: FETCH_TIMEOUT_MS }).catch(() => null);
  if (!listed || listed.status !== 0) return null;
  const theirs = listed.stdout.split(/\s/)[0] ?? "";
  const ours = (await runGit(repo, ["rev-parse", ref]).catch(() => null))?.stdout ?? "";
  return theirs !== "" && theirs !== ours;
}

export const IGNORED = [".DS_Store", "__pycache__/", "*.pyc", ".venv/", "venv/", "node_modules/", ".env"];

const DROPPED_DIRS = new Set(["__pycache__", ".venv", "venv", "node_modules"]);

export const isDropping = (rel: string) => {
  const segs = rel.split("/");
  const base = segs.at(-1)!;
  return base === ".DS_Store" || base.endsWith(".pyc") || base === ".env" || segs.some((s) => DROPPED_DIRS.has(s));
};

// Paths git would report as changed or untracked, without Finder and Python droppings.
export async function dirtyPaths(repo: string, ...pathspec: string[]): Promise<string[]> {
  const raw = (await must(repo, ["status", "--porcelain=v2", "-z", "-uall", ...(pathspec.length ? ["--", ...pathspec] : [])])).stdout;
  const out: string[] = [];
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const f = parts[i]!.split(" ");
    if (f[0] === "?" || f[0] === "!") out.push(parts[i]!.slice(2));
    else if (f[0] === "1") out.push(f.slice(8).join(" "));
    else if (f[0] === "2") out.push(f.slice(9).join(" ")), i++;
    else if (f[0] === "u") out.push(f.slice(10).join(" "));
  }
  return out.filter((p) => !isDropping(p));
}

// Merges the managed ignore block into the policy repo's .gitignore; true when the file changed.
export function ensureIgnore(repo: string): boolean {
  const file = join(repo, ".gitignore");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const next = mergeExclude(current, IGNORED, NAME);
  if (next === current) return false;
  writeFileSync(file, next);
  return true;
}

export async function pull(repo: string, opts: GitOptions = {}): Promise<PullResult> {
  const dirty = (await dirtyPaths(repo)).length > 0;
  const fetchFailed = (detail: string): PullResult => ({ state: classifyRemote(detail) === "offline" ? "offline" : "fetch_failed", detail });
  try {
    const fetch = await runGit(repo, ["fetch", "origin"], { timeoutMs: FETCH_TIMEOUT_MS, ...opts });
    if (fetch.status !== 0 && !dirty) return fetchFailed(fetch.stderr.trim() || `fetch exited ${fetch.status}`);
  } catch (e) {
    if (e instanceof GitError && !dirty) return fetchFailed(e.message);
    if (!(e instanceof GitError)) throw e;
  }
  // The fetch only moves remote-tracking refs, so the freshness check sees the clone caught up.
  if (dirty) return { state: "dirty" };

  const { ref, commit } = await tracking(repo);
  if (!ref) return { state: "ahead" };
  const { ahead, behind } = await counts(repo, ref);
  if (ahead && behind) return (await rebaseOwnCommits(repo, ref)) ? { state: "ahead" } : await notMerged(repo, ref);
  if (behind) {
    const merge = await runGit(repo, ["merge", "--ff-only", ref]);
    if (merge.status !== 0) return notMerged(repo, ref, merge.stderr.trim());
    return { state: "ok" };
  }
  return { state: ahead ? "ahead" : "ok", caughtUpAt: commit };
}

export function flaggedAction(repo: string, files: string[]): string {
  const paths = files.map((f) => `"${f}"`).join(" ");
  const run = (flag: string) => `git -C "${repo}" update-index --no-${flag} -- ${paths}`;
  return `git hides your local edits to ${files.join(", ")} in ${repo} (skip-worktree or assume-unchanged), and the remote changed ${files.length > 1 ? "them" : "it"}. Run ${run("skip-worktree")} and ${run("assume-unchanged")}; git status then shows the edits to commit, stash, or discard`;
}

// git status shows nothing for a file marked skip-worktree or assume-unchanged, yet git refuses to update it.
async function notMerged(repo: string, ref: string, detail?: string): Promise<PullResult> {
  const marked = new Set(
    (await must(repo, ["ls-files", "-v", "-z"])).stdout.split("\0").filter((l) => /^[Shs] /.test(l)).map((l) => l.slice(2)),
  );
  const files = marked.size ? (await must(repo, ["diff", "--name-only", "-z", "HEAD", ref])).stdout.split("\0").filter((f) => marked.has(f)) : [];
  if (files.length) return { state: "flagged", files };
  return detail === undefined ? { state: "diverged" } : { state: "diverged", detail };
}

export const OWN_COMMIT_PREFIX = `${NAME}: `;

// A pin move a sync made to follow a ref, carried as a commit trailer so replay can tell it from a deliberate pin change.
export type FollowMove = Pick<PinMove, "alias" | "from" | "to">;
const FOLLOW_TRAILER = "Enplace-Follow";
const FOLLOW_LINE = new RegExp(`^${FOLLOW_TRAILER}: ([a-z0-9][a-z0-9-]*) ([0-9a-f]{40}) ([0-9a-f]{40})$`, "gm");

export const withMoves = (message: string, moves: FollowMove[]): string =>
  moves.length ? `${message}\n\n${moves.map((m) => `${FOLLOW_TRAILER}: ${m.alias} ${m.from} ${m.to}`).join("\n")}` : message;

// Chains a source's moves (a to b, then b to c) into one, so the record matches the net pin change.
export function mergeMoves(moves: FollowMove[], next: FollowMove[]): FollowMove[] {
  const out = [...moves];
  for (const m of next) {
    const at = out.findIndex((e) => e.alias === m.alias);
    if (at < 0) out.push(m);
    else out[at] = out[at]!.to === m.from ? { alias: m.alias, from: out[at]!.from, to: m.to } : m;
  }
  return out;
}

interface LocalCommit {
  sha: string;
  subject: string;
  moves: FollowMove[];
}

async function localCommits(repo: string, ref: string, tip = "HEAD"): Promise<LocalCommit[]> {
  const log = (await must(repo, ["log", "--no-show-signature", "--reverse", "--format=%x00%H%n%B", `${ref}..${tip}`])).stdout;
  return log.split("\0").filter(Boolean).map((entry) => {
    const [sha = "", subject = "", ...body] = entry.split("\n");
    const moves = [...body.join("\n").matchAll(FOLLOW_LINE)].map(([, alias, from, to]) => ({ alias: alias!, from: from!, to: to! }));
    return { sha, subject, moves };
  });
}

// Moves the local-only commits onto ref when every one of them is a commit enplace made.
async function rebaseOwnCommits(repo: string, ref: string): Promise<boolean> {
  const commits = await localCommits(repo, ref);
  if (!commits.every((c) => c.subject.startsWith(OWN_COMMIT_PREFIX))) return false;
  return (await integrateOwnCommits(repo, ref)).landed;
}

type Integrated = { landed: true } | { landed: false; reason: string };

// Builds the local-only commits on top of ref in a scratch worktree, then lands the result with
// `reset --keep`, which refuses instead of overwriting an uncommitted edit. A commit carrying a
// follow move is replayed rather than rebased, because git would land its pin line wherever it merges cleanly.
async function integrateOwnCommits(repo: string, ref: string): Promise<Integrated> {
  const original = (await must(repo, ["rev-parse", "HEAD"])).stdout;
  const branch = await runGit(repo, ["symbolic-ref", "-q", "HEAD"]);
  if (branch.status !== 0) return { landed: false, reason: "HEAD is detached" };
  const commits = await localCommits(repo, ref);
  const replay = await planReplay(repo, ref, original);
  let rebaseFailed = "";
  const built = await withScratch(repo, original, async (wt, hooks) => {
    if (!commits.some((c) => c.moves.length)) {
      const r = await runGit(wt, ["-c", `core.hooksPath=${hooks}`, "rebase", "-q", ref], SCRATCH);
      if (r.status === 0) return (await must(wt, ["rev-parse", "HEAD"], SCRATCH)).stdout;
      rebaseFailed = r.stderr.trim().split("\n").pop() ?? "";
      await runGit(wt, ["rebase", "--abort"], SCRATCH).catch(() => undefined);
    }
    return replay ? applyReplay(wt, ref, original, replay) : null;
  });
  if (!built) return { landed: false, reason: rebaseFailed ? `rebase conflict: ${rebaseFailed}` : "the local commits could not be replayed onto the remote" };
  const moved = (await must(repo, ["rev-parse", "HEAD"])).stdout !== original || (await runGit(repo, ["symbolic-ref", "-q", "HEAD"])).stdout !== branch.stdout;
  if (moved) return { landed: false, reason: "the branch moved while the local commits were being replayed" };
  const kept = await runGit(repo, ["reset", "--keep", "-q", built], SCRATCH);
  if (kept.status !== 0) return { landed: false, reason: `local edits to files the remote changed: ${kept.stderr.trim().split("\n")[0] ?? ""}` };
  await dropBackupTags(repo);
  return { landed: true };
}

// Every git command in a scratch worktree runs with enplace's own hooks disarmed.
const SCRATCH: GitOptions = { env: { ENPLACE_NO_SYNC: "1" } };
const SCRATCH_PREFIX = `${NAME}-wt-`;

// A detached worktree of repo at start, removed afterwards. The commit fn returns stays reachable
// only until the caller lands it, so the caller lands it before anything prunes.
async function withScratch<T>(repo: string, start: string, fn: (wt: string, hooks: string) => Promise<T>): Promise<T | null> {
  await sweepScratch(repo);
  const root = mkdtempSync(join(tmpdir(), SCRATCH_PREFIX));
  const wt = join(root, "wt");
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  try {
    const add = await runGit(repo, ["-c", `core.hooksPath=${hooks}`, "worktree", "add", "-q", "--detach", wt, start], SCRATCH);
    if (add.status !== 0) return null;
    return await fn(wt, hooks);
  } finally {
    const removed = await runGit(repo, ["worktree", "remove", "--force", wt], SCRATCH).catch(() => null);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (removed?.status !== 0) await runGit(repo, ["worktree", "prune"], SCRATCH).catch(() => undefined);
  }
}

// A killed sync leaves its scratch worktree registered; one older than a sync can run is removed.
async function sweepScratch(repo: string): Promise<void> {
  const list = await runGit(repo, ["worktree", "list", "--porcelain"]).catch(() => null);
  if (list?.status !== 0) return;
  for (const line of list.stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const path = line.slice("worktree ".length).trim();
    if (!dirname(path).split(/[\\/]/).pop()?.startsWith(SCRATCH_PREFIX)) continue;
    let age = Infinity;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      // gone from disk: prune below drops it
    }
    if (age < STALE_LOCK_MS) continue;
    await runGit(repo, ["worktree", "remove", "--force", path], SCRATCH).catch(() => undefined);
    rmSync(dirname(path), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  await runGit(repo, ["worktree", "prune"], SCRATCH).catch(() => undefined);
}

// Recovery tags an older build left behind while it rewrote the branch in place.
async function dropBackupTags(repo: string): Promise<void> {
  const listed = (await runGit(repo, ["tag", "-l", `${NAME}-replay-backup-*`]).catch(() => null))?.stdout.split("\n").filter(Boolean) ?? [];
  if (listed.length) await runGit(repo, ["tag", "-d", ...listed]).catch(() => undefined);
}

// R41/R45: enplace's own commits replay their policy edits on the remote file instead of parking the device.
type ReplayOp =
  | { kind: "reach"; item: string; was: Reach | null; reach: Reach | null }
  | { kind: "repo_copy"; item: string; was: Reach | null; reach: Reach | null }
  | { kind: "group"; name: string; was: string[] | null; repos: string[] | null }
  | { kind: "mcp"; name: string; was: McpDef | null; def: McpDef | null }
  | { kind: "skill"; name: string; was: SkillSettings | null; def: SkillSettings | null }
  | { kind: "hook_removal"; name: string; was: HookDef }
  | { kind: "mcp_ignore"; agent: string; was: string[] | null; names: string[] }
  | { kind: "export"; repo: string; was: Record<string, string | null>; skills: Record<string, string | null> }
  | { kind: "source"; alias: string; was: SourceFields | null; def: SourceFields | null }
  | { kind: "source_fields"; alias: string; was: Partial<SourceFields>; set: Partial<SourceFields>; def: SourceFields }
  | { kind: "follow"; move: FollowMove };

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])])) : v;
const canon = (v: unknown) => JSON.stringify(sortKeys(v));

// null: the policy does not have the agent. A default agent is there without a table.
const agentAt = (p: Policy, agent: string) => p.agents[agent] ?? (DEFAULT_ACTIVE.includes(agent) ? {} : null);
const ignoreAt = (p: Policy, agent: string) => {
  const def = agentAt(p, agent);
  return def && (def.mcp?.ignore ?? []);
};

// The policy without the parts opsBetween turns into ops, and without repoOnly, which the parser derives.
function unreplayed(p: Policy, agents: string[]): string {
  const { mcp: _m, skills: _s, hook: _h, sources: _o, groups: _g, reach: _r, exports: _e, repoCopy: _c, repoOnly: _d, agents: _a, ...rest } = p;
  const settings = agents.map((agent) => {
    const def = agentAt(p, agent);
    return def && { ...def, mcp: { ...def.mcp, ignore: undefined } };
  });
  return canon({ ...rest, settings });
}

function opsBetween(before: Policy, after: Policy, moves: FollowMove[]): ReplayOp[] {
  const ops: ReplayOp[] = [];
  const agents = [...new Set([...Object.keys(before.agents), ...Object.keys(after.agents)])];
  if (unreplayed(before, agents) !== unreplayed(after, agents)) throw new Error("cannot replay a commit that edits a policy table no replay op covers");
  for (const agent of agents) {
    const was = ignoreAt(before, agent);
    const names = ignoreAt(after, agent);
    if (names && canon(was) !== canon(names)) ops.push({ kind: "mcp_ignore", agent, was, names });
  }
  for (const name of new Set([...Object.keys(before.hook), ...Object.keys(after.hook)])) {
    const was = before.hook[name];
    const def = after.hook[name];
    if (canon(was) === canon(def)) continue;
    if (!was || def) throw new Error(`cannot replay hook:${name}: a commit defined it`);
    ops.push({ kind: "hook_removal", name, was });
  }
  // A removed definition replays as a check-only op (def null); the reach op that follows deletes the entry.
  for (const name of new Set([...Object.keys(before.mcp), ...Object.keys(after.mcp)])) {
    const was = before.mcp[name] ?? null;
    const def = after.mcp[name] ?? null;
    if (canon(was) !== canon(def)) ops.push({ kind: "mcp", name, was, def });
  }
  for (const name of new Set([...Object.keys(before.skills), ...Object.keys(after.skills)])) {
    const was = before.skills[name] ?? null;
    const def = after.skills[name] ?? null;
    if (canon(was) !== canon(def)) ops.push({ kind: "skill", name, was, def });
  }
  const fields = (d: Policy["sources"][string] | undefined): SourceFields | null => {
    if (!d) return null;
    const { skills: _skills, ...rest } = d;
    return rest;
  };
  const wholeSource = new Set<string>();
  for (const alias of new Set([...Object.keys(before.sources), ...Object.keys(after.sources)])) {
    const was = fields(before.sources[alias]);
    const now = fields(after.sources[alias]);
    if (canon(was) === canon(now)) continue;
    if (!was || !now) {
      ops.push({ kind: "source", alias, was, def: now });
      if (!now) wholeSource.add(`source:${alias}`);
      continue;
    }
    const changed = (Object.keys({ ...was, ...now }) as (keyof SourceFields)[]).filter((k) => canon(was[k]) !== canon(now[k]));
    const move = moves.find((m) => m.alias === alias && m.from === was.pin && m.to === now.pin);
    // source update sets pin and follow together, so a deliberate change to either replays both.
    const deliberate = changed.includes("follow") || (changed.includes("pin") && !move);
    if (move && !deliberate) ops.push({ kind: "follow", move });
    const keys = [...changed.filter((k) => k !== "pin" && k !== "follow"), ...(deliberate ? (["pin", "follow"] as const) : [])];
    if (keys.length) ops.push({ kind: "source_fields", alias, was: Object.fromEntries(keys.map((k) => [k, was[k]])), set: Object.fromEntries(keys.map((k) => [k, now[k]])), def: now });
  }
  for (const name of new Set([...Object.keys(before.groups), ...Object.keys(after.groups)])) {
    const was = before.groups[name] ?? null;
    const repos = after.groups[name] ?? null;
    if (canon(was) !== canon(repos)) ops.push({ kind: "group", name, was, repos });
  }
  for (const item of [...new Set([...Object.keys(before.reach), ...Object.keys(after.reach)])].sort()) {
    const was = before.reach[item] ?? null;
    const reach = after.reach[item] ?? null;
    if (!wholeSource.has(item) && !sameReach(was ?? undefined, reach ?? undefined)) ops.push({ kind: "reach", item, was, reach });
  }
  for (const item of [...new Set([...Object.keys(before.repoCopy ?? {}), ...Object.keys(after.repoCopy ?? {})])].sort()) {
    const was = before.repoCopy?.[item] ?? null;
    const reach = after.repoCopy?.[item] ?? null;
    if (!sameReach(was ?? undefined, reach ?? undefined)) ops.push({ kind: "repo_copy", item, was, reach });
  }
  // A removed key replays as null, guarded by its previous value like an edit.
  for (const repo of new Set([...Object.keys(before.exports), ...Object.keys(after.exports)])) {
    const was = before.exports[repo] ?? {};
    const skills = after.exports[repo] ?? {};
    const changed = Object.fromEntries([...new Set([...Object.keys(was), ...Object.keys(skills)])].filter((k) => was[k] !== skills[k]).map((k) => [k, skills[k] ?? null]));
    if (Object.keys(changed).length) ops.push({ kind: "export", repo, was: Object.fromEntries(Object.keys(changed).map((k) => [k, was[k] ?? null])), skills: changed });
  }
  return ops;
}

// An entry both sides changed since the merge base cannot be composed, so the replay stops and the device reports the conflict.
// start is the remote policy before this commit's ops, so an entry a definition op just created still reads as new.
function applyOp(text: string, op: ReplayOp, start: Policy, library: string[], shipped: string[], kept: FollowMove[], localMoves: FollowMove[], remoteMoves: FollowMove[]): string {
  const parse = (t: string) => parsePolicy(t, library, sourceSkillNames(t), undefined, shipped);
  const sourceAt = (alias: string): SourceFields | undefined => {
    const def = parse(text).policy.sources[alias];
    if (!def) return undefined;
    const { skills: _skills, ...rest } = def;
    return rest;
  };
  switch (op.kind) {
    case "reach": {
      const current = start.reach[op.item];
      if (sameReach(current, op.reach ?? undefined)) return text;
      if (!sameReach(current, op.was ?? undefined)) throw new Error(`cannot replay ${op.item}: the remote changed its entry too`);
      return setReach(text, op.item, op.reach);
    }
    case "repo_copy": {
      const current = start.repoCopy?.[op.item];
      if (sameReach(current, op.reach ?? undefined)) return text;
      if (!sameReach(current, op.was ?? undefined)) throw new Error(`cannot replay the repo copy of ${op.item}: the remote changed it too`);
      return setRepoCopy(text, op.item, op.reach);
    }
    case "group": {
      const current = start.groups[op.name] ?? null;
      if (canon(current) === canon(op.repos)) return text;
      if (canon(current) !== canon(op.was)) throw new Error(`cannot replay group ${op.name}: the remote changed it too`);
      return setGroup(text, op.name, op.repos);
    }
    case "mcp": {
      const current = start.mcp[op.name] ?? null;
      if (canon(current) === canon(op.def)) return text;
      if (canon(current) !== canon(op.was)) throw new Error(`cannot replay mcp:${op.name}: the remote changed its definition too`);
      return op.def ? defineItem(text, `mcp:${op.name}`, op.def) : text;
    }
    case "skill": {
      const current = start.skills[op.name] ?? null;
      if (canon(current) === canon(op.def)) return text;
      if (canon(current) !== canon(op.was)) throw new Error(`cannot replay skill:${op.name}: the remote changed its definition too`);
      return op.def ? defineItem(text, `skill:${op.name}`, op.def) : text;
    }
    // Check only, like a removed mcp definition: the reach op that follows deletes the table.
    case "hook_removal": {
      const current = start.hook[op.name];
      if (current && canon(current) !== canon(op.was)) throw new Error(`cannot replay hook:${op.name}: the remote changed its definition too`);
      return text;
    }
    case "mcp_ignore": {
      const current = ignoreAt(start, op.agent);
      if (canon(current) === canon(op.names)) return text;
      if (canon(current) !== canon(op.was)) throw new Error(`cannot replay the ignore list of ${op.agent}: the remote changed it too`);
      return setMcpIgnore(text, op.agent, op.names, DEFAULT_ACTIVE.includes(op.agent));
    }
    case "export": {
      const current = start.exports[op.repo] ?? {};
      const todo = Object.fromEntries(Object.entries(op.skills).filter(([k, v]) => {
        if ((current[k] ?? null) === v) return false;
        if ((current[k] ?? null) !== op.was[k]) throw new Error(`cannot replay the export of ${k} to ${op.repo}: the remote changed it too`);
        return true;
      }));
      if (!Object.keys(todo).length) return text;
      const merged = Object.entries({ ...current, ...todo }).filter((e): e is [string, string] => e[1] !== null);
      return setExport(text, op.repo, Object.fromEntries(merged));
    }
    case "source": {
      const startDef = start.sources[op.alias];
      const current = startDef ? (({ skills: _s, ...rest }) => rest)(startDef) : null;
      // A followed source's pin moves on its own, so it stays out of the comparison.
      const cmp = (d: SourceFields | null) => canon(d && current?.follow ? { ...d, pin: null } : d);
      if (cmp(current) === cmp(op.def)) return text;
      if (cmp(current) !== cmp(op.was)) throw new Error(`cannot replay source ${op.alias}: the remote changed its definition too`);
      return writeSource(text, op.alias, op.def);
    }
    case "source_fields": {
      const current = sourceAt(op.alias);
      if (!current) throw new Error(`cannot replay source ${op.alias}: the remote removed it`);
      const todo = Object.fromEntries(Object.entries(op.set).filter(([k, v]) => {
        const key = k as keyof SourceFields;
        if (canon(current[key]) === canon(v)) return false;
        const followedFrom = (from: string) => from === op.was.pin || localMoves.some((m) => m.alias === op.alias && m.from === from && m.to === op.was.pin);
        const followed = key === "pin" && remoteMoves.some((m) => m.alias === op.alias && m.to === current.pin && followedFrom(m.from));
        if (!followed && canon(current[key]) !== canon(op.was[key])) throw new Error(`cannot replay source ${op.alias}: the remote changed ${k} too`);
        return true;
      }));
      return Object.keys(todo).length ? writeSource(text, op.alias, { ...current, ...todo }) : text;
    }
    // A follow move lands only where the remote still follows from the same pin; elsewhere the remote's pin
    // stands and the next sync recomputes the move from the remote's follow.
    case "follow": {
      const current = sourceAt(op.move.alias);
      if (!current?.follow || current.pin !== op.move.from) return text;
      kept.push(op.move);
      return writeSource(text, op.move.alias, { ...current, pin: op.move.to });
    }
  }
}

const changedIn = async (repo: string, range: string): Promise<string[]> =>
  (await must(repo, ["diff", "--name-only", "-z", "--no-renames", range])).stdout.split("\0").filter(Boolean);

// Skill folders present at ref, so an entry naming a skill only the remote has still parses.
async function libraryAt(repo: string, ref: string): Promise<string[]> {
  const files = (await must(repo, ["ls-tree", "-r", "--name-only", ref])).stdout.split("\n").filter((p) => p.endsWith("/SKILL.md"));
  const names = files.map((p) => {
    const segs = p.split("/");
    return segs.length === 4 && segs[0] === "installed" ? segs[2]! : segs.length === 2 ? segs[0]! : null;
  }).filter((n): n is string => n !== null);
  return [...new Set(names)];
}

// Skills some device records as committed to a repo at ref, so an entry for one still parses.
async function repoSkillsAt(repo: string, ref: string, objects: GitObjects): Promise<string[]> {
  const files = (await must(repo, ["ls-tree", "--name-only", ref, `${DEVICES_DIR}/`])).stdout.split("\n").filter((p) => p.endsWith(".toml"));
  const invs: Record<string, ReturnType<typeof parseInventory>> = {};
  for (const p of files) {
    const device = p.slice(DEVICES_DIR.length + 1, -".toml".length);
    const text = await objects.read(`${ref}:${p}`);
    try {
      if (text !== null) invs[device] = parseInventory(device, text);
    } catch {
      continue;
    }
  }
  return repoSkillNamesIn(invs);
}

interface Replay {
  text: string;
  policyChanged: boolean;
  kept: FollowMove[];
  present: string[];
  deleted: string[];
}

// Reads only git objects, so nothing here races an edit in the working tree. null refuses the replay.
async function planReplay(repo: string, ref: string, original: string): Promise<Replay | null> {
  // One process serves every file this replay reads, and closes even where the replay is refused.
  const objects = gitObjects(repo);
  try {
    return await replayPlan(repo, ref, original, objects);
  } finally {
    objects.close();
  }
}

async function replayPlan(repo: string, ref: string, original: string, objects: GitObjects): Promise<Replay | null> {
  const mb = (await runGit(repo, ["merge-base", original, ref])).stdout.trim();
  if (!mb) return null;
  const [local, remote] = await Promise.all([changedIn(repo, `${mb}..${original}`), changedIn(repo, `${mb}..${ref}`)]);
  for (const p of local) {
    if (p === POLICY_FILE || !remote.includes(p)) continue;
    const [mine, theirs] = await Promise.all([objects.read(`${original}:${p}`), objects.read(`${ref}:${p}`)]);
    if (mine !== theirs) return null;
  }
  const commits = await localCommits(repo, ref);
  if (!commits.length) return null;
  const remoteMoves = (await localCommits(repo, mb, ref)).reduce<FollowMove[]>((moves, c) => mergeMoves(moves, c.moves), []);
  const remoteText = await objects.read(`${ref}:${POLICY_FILE}`);
  if (remoteText === null) return null;

  const library = [...new Set([...(await libraryAt(repo, original)), ...(await libraryAt(repo, ref))])];
  const shipped = [...new Set([...(await repoSkillsAt(repo, original, objects)), ...(await repoSkillsAt(repo, ref, objects))])];
  const parse = (t: string) => parsePolicy(t, library, sourceSkillNames(t), undefined, shipped);
  let text = remoteText;
  const kept: FollowMove[] = [];
  let localMoves: FollowMove[] = [];
  for (const { sha: c, moves } of commits) {
    localMoves = mergeMoves(localMoves, moves);
    const before = (await objects.read(`${c}^:${POLICY_FILE}`)) ?? "# policy\n";
    const after = await objects.read(`${c}:${POLICY_FILE}`);
    if (after === null) return null;
    const pa = parse(after);
    if (pa.errors.length) return null;
    const pb = parse(before);
    if (pb.errors.length) continue;
    let ops: ReplayOp[];
    try {
      ops = opsBetween(pb.policy, pa.policy, moves);
    } catch {
      return null;
    }
    const start = parse(text).policy;
    for (const op of ops) {
      try {
        text = applyOp(text, op, start, library, shipped, kept, localMoves, remoteMoves);
      } catch {
        return null;
      }
      if (parse(text).errors.length) return null;
    }
  }
  const files = local.filter((p) => p !== POLICY_FILE);
  const atOriginal = new Set((await must(repo, ["ls-tree", "-r", "-z", "--name-only", original])).stdout.split("\0").filter(Boolean));
  return { text, policyChanged: text !== remoteText, kept, present: files.filter((p) => atOriginal.has(p)), deleted: files.filter((p) => !atOriginal.has(p)) };
}

// Windows caps a command line near 32k characters; a path list goes to git in slices well under it.
const chunks = (paths: string[], size = 100) => Array.from({ length: Math.ceil(paths.length / size) }, (_, i) => paths.slice(i * size, (i + 1) * size));

// Inside the scratch worktree: the remote's tree, plus the local commits' library files from git
// objects and the replayed policy text, committed on top of ref. Returns the commit, or null.
async function applyReplay(wt: string, ref: string, original: string, replay: Replay): Promise<string | null> {
  try {
    await must(wt, ["reset", "--hard", "-q", ref], SCRATCH);
    for (const part of chunks(replay.deleted)) await must(wt, ["--literal-pathspecs", "rm", "-r", "-f", "-q", "--ignore-unmatch", "--", ...part], SCRATCH);
    for (const part of chunks(replay.present)) await must(wt, ["--literal-pathspecs", "checkout", original, "--", ...part], SCRATCH);
    if (replay.policyChanged) {
      writeFileSync(join(wt, POLICY_FILE), replay.text.endsWith("\n") ? replay.text : `${replay.text}\n`);
      await must(wt, ["add", "--", POLICY_FILE], SCRATCH);
    }
    if ((await runGit(wt, ["diff", "--cached", "--quiet"], SCRATCH)).status !== 0) {
      const message = withMoves(`${OWN_COMMIT_PREFIX}sync: replay local commits onto the remote`, mergeMoves([], replay.kept));
      await must(wt, ["-c", "user.useConfigOnly=true", "commit", "-q", "-m", message], SCRATCH);
    }
    return (await must(wt, ["rev-parse", "HEAD"], SCRATCH)).stdout;
  } catch {
    return null;
  }
}

const REJECTED = /rejected|non-fast-forward|fetch first|cannot lock ref|failed to update ref/i;

export type RemoteFailure = "non_fast_forward" | "push_rejected" | "push_auth" | "offline";

const NON_FF = /non-fast-forward|fetch first|rebase (conflict|failed)/i;
const REFUSED_REF = /\[(remote )?rejected\]|declined/i;
const NOT_FOUND = /repository not found/i;
const AUTH_HINT = /permission denied|permission to .* denied|host key verification failed|authentication failed|could not read username|invalid username or password|publickey|\b40[13]\b/i;
const NETWORK = /could not resolve (host|hostname)|failed to connect to|couldn't connect to server|connection refused|connection reset|timed out|network is (unreachable|down)|host is down|no route to host/i;

export function classifyRemote(reason = ""): RemoteFailure {
  if (NON_FF.test(reason)) return "non_fast_forward";
  if (REFUSED_REF.test(reason)) return "push_rejected";
  if (NOT_FOUND.test(reason)) return "push_rejected";
  if (AUTH_HINT.test(reason)) return "push_auth";
  if (NETWORK.test(reason)) return "offline";
  return "push_rejected";
}

export function remoteReasonLine(reason = ""): string {
  const lines = reason.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /\[(remote )?rejected\]/i.test(l)) ?? lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? "unknown reason";
  // git quotes the whole remote URL, and a query or fragment can carry a credential.
  return redactUrl(line.replace(/^(!\s*|fatal:\s*|error:\s*)/i, ""));
}

export function pushFailureAction(kind: Exclude<RemoteFailure, "offline">, short: string, reason: string | undefined, repo: string, retry: string): { reason_code: string; action: string } {
  const why = remoteReasonLine(reason);
  if (kind === "push_auth") return { reason_code: "push_auth", action: `The remote refused the credentials for ${short} (${why}); fix git access to origin, then ${retry}.` };
  return { reason_code: "push_rejected", action: `The remote did not accept ${short} (${why}); fetch the remote and reconcile ${repo}, then ${retry}.` };
}

export function fetchFailureAction(reason: string | undefined, repo: string, retry: string): { reason_code: string; action: string } {
  const why = remoteReasonLine(reason);
  if (classifyRemote(reason) === "push_auth") return { reason_code: "fetch_failed", action: `The remote refused the credentials for ${repo} (${why}); fix git access to origin, then ${retry}.` };
  return { reason_code: "fetch_failed", action: `Could not fetch origin for ${repo} (${why}); check the origin URL and access, then ${retry}.` };
}

function head(repo: string): Promise<string> {
  return memoGitState(repo, "head", async () => (await must(repo, ["rev-parse", "HEAD"])).stdout);
}

async function push(repo: string, hasUpstream: boolean): Promise<GitResult> {
  const args = hasUpstream ? ["push"] : ["push", "-u", "origin", "HEAD"];
  return runGit(repo, args, { timeoutMs: PUSH_TIMEOUT_MS });
}

// R41: only a clone whose local-only commits are all enplace's own may be rebased or replayed.
// null means the local-only commits cannot be named (no upstream), so the rebase is left to fail on its own.
async function localCommitsAreOwn(repo: string): Promise<boolean | null> {
  const ref = await upstreamRef(repo);
  if (!ref) return null;
  const r = await runGit(repo, ["log", "--format=%s", `${ref}..HEAD`]);
  if (r.status !== 0) return null;
  return r.stdout.split("\n").filter(Boolean).every((s) => s.startsWith(OWN_COMMIT_PREFIX));
}

async function pushWithRetry(repo: string, beforePush: string, configured: boolean, ahead: number | undefined): Promise<Omit<PushResult, "commit">> {
  let integrated: { before: string; onto: string } | undefined;
  try {
    const directCount = ahead ?? Number((await runGit(repo, ["rev-list", "--count", "HEAD"]).catch(() => null))?.stdout ?? 0);
    let r = await push(repo, configured);
    if (r.status === 0) return { pushed: true, pushedCommits: directCount };
    if (!REJECTED.test(r.stderr)) return { pushed: false, reason: r.stderr.trim() || `push exited ${r.status}` };

    if ((await localCommitsAreOwn(repo)) === false) {
      return { pushed: false, reason: `${remoteReasonLine(r.stderr)}; local commits are not enplace's own, so they were not rebased` };
    }

    const fetched = await runGit(repo, ["fetch", "origin"], { timeoutMs: FETCH_TIMEOUT_MS });
    if (fetched.status !== 0) return { pushed: false, reason: fetched.stderr.trim() || `fetch exited ${fetched.status}` };
    let { ref: up, configured: tracked } = await tracking(repo);
    if (!up) return { pushed: false, reason: `${remoteReasonLine(r.stderr)}; the branch has no upstream to replay onto` };
    const onto = (await must(repo, ["rev-parse", up])).stdout;
    let distance = await counts(repo, up);
    if (distance.behind > 0) {
      const done = await integrateOwnCommits(repo, up);
      if (!done.landed) return { pushed: false, reason: `rebase conflict while retrying push: ${done.reason}` };
      integrated = { before: beforePush, onto };
      ({ ref: up, configured: tracked } = await tracking(repo));
      if (!up) return { pushed: false, reason: "the branch lost its upstream after replay", integrated };
      distance = await counts(repo, up);
    }
    const retryCount = distance.ahead;
    r = await push(repo, tracked);
    if (r.status === 0) return { pushed: true, pushedCommits: retryCount, ...(integrated ? { integrated } : {}) };
    return { pushed: false, reason: r.stderr.trim() || `push exited ${r.status}`, ...(integrated ? { integrated } : {}) };
  } catch (e) {
    if (e instanceof GitError) return { pushed: false, reason: e.message, ...(integrated ? { integrated } : {}) };
    throw e;
  }
}

async function commitChanges(repo: string, message: string, paths?: string[]): Promise<boolean> {
  // An empty list stages nothing, so a caller with nothing to add still pushes its earlier commits.
  if (!paths) await must(repo, ["add", "-A"]);
  else if (paths.length) await must(repo, ["add", "-A", "--", ...paths]);
  const staged = await runGit(repo, ["diff", "--cached", "--quiet"]);
  let committed = false;
  if (staged.status === 1) {
    const args = ["-c", "user.useConfigOnly=true", "commit", "-q", "-m", message];
    const commit = await runGit(repo, args);
    if (commit.status !== 0) {
      if (/user\.(name|email)|identity|who you are/i.test(commit.stderr)) {
        throw new Error(`git identity is not configured in ${repo}: set user.name and user.email`);
      }
      throw failure(args, commit);
    }
    committed = true;
  } else if (staged.status !== 0) {
    throw failure(["diff"], staged);
  }
  return committed;
}

export async function commitLocal(repo: string, message: string, paths?: string[]): Promise<{ commit: string; committed: boolean }> {
  const committed = await commitChanges(repo, message, paths);
  return { commit: await head(repo), committed };
}

export async function commitAndPush(repo: string, message: string, paths?: string[]): Promise<PushResult> {
  await commitChanges(repo, message, paths);
  const { commit: tip, ref, configured } = await tracking(repo);
  const before = tip ?? await head(repo);
  const ahead = ref ? (await counts(repo, ref)).ahead : undefined;
  if (ahead === 0) return { commit: before, pushed: true };

  const result = await pushWithRetry(repo, before, configured, ahead);
  return { ...result, commit: await head(repo) };
}

export const STALE_LOCK_MS = 10 * 60_000;
// A lock this old is taken over even when its pid still answers: a sync that has run this long, or a
// pid the system handed to an unrelated process, must not park the device forever.
export const LIVE_LOCK_MAX_MS = 60 * 60_000;

export interface LockOptions {
  dir?: string;
  staleMs?: number;
  name?: string;
}

interface LockBody {
  pid: number;
  machine: string;
  at: number;
  owner: string;
}

interface LockState {
  body: LockBody | null;
  ageMs: number;
}

// The lock as it reads now, or null when there is no file to take over. An unreadable body is judged by mtime.
const lockState = (file: string): LockState | null => {
  try {
    const text = readFileSync(file, "utf8");
    const body = JSON.parse(text) as LockBody;
    if (body && typeof body === "object" && typeof body.at === "number") return { body, ageMs: Date.now() - body.at };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    // unreadable body: fall back to mtime
  }
  try {
    return { body: null, ageMs: Date.now() - statSync(file).mtimeMs };
  } catch {
    return null;
  }
};

// Random id kept in the per-machine temp dir, so a roamed config dir does not carry it to another
// machine and a hostname change does not alter it.
export function machineId(): string {
  const file = join(tmpdir(), `${NAME}-machine-id`);
  const read = () => readFileSync(file, "utf8").trim();
  try {
    return read();
  } catch {
    // not created yet
  }
  const id = randomBytes(16).toString("hex");
  try {
    writeFileSync(file, id, { flag: "wx" });
    return id;
  } catch {
    try {
      return read();
    } catch {
      return id;
    }
  }
}

// The pid of the sync holding the lock, when it runs on this machine; null once the lock is gone or if it is another machine's.
export function lockHolderPid(opts: Pick<LockOptions, "dir" | "name"> = {}): number | null {
  const body = lockState(join(opts.dir ?? configDir(), opts.name ?? "sync.lock"))?.body;
  return body && body.machine === machineId() && typeof body.pid === "number" ? body.pid : null;
}

const readOwner = (file: string): string | null => lockState(file)?.body?.owner ?? null;

const pidRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

// A lock written by a process that still runs on this machine is held, whatever its age: taking it
// over would put a second writer inside the section. A body from another machine, or from this process
// itself (an earlier release that failed), can only be judged by age.
const heldByLiveProcess = (state: LockState): boolean => {
  const body = state.body;
  return (
    body !== null &&
    body.machine === machineId() &&
    typeof body.pid === "number" &&
    body.pid > 0 &&
    body.pid !== process.pid &&
    state.ageMs < LIVE_LOCK_MAX_MS &&
    pidRunning(body.pid)
  );
};

// An owner that is gone from this machine cannot be inside the section, so its lock is free at once.
const deadOnThisMachine = ({ body }: LockState): boolean =>
  body !== null && body.machine === machineId() && typeof body.pid === "number" && body.pid > 0 && body.pid !== process.pid && !pidRunning(body.pid);

const doneMarker = (file: string, owner: string): string => `${file}.${owner}.done`;

const lockIsStale = (file: string, state: LockState, staleMs: number): boolean =>
  ((state.ageMs >= staleMs || deadOnThisMachine(state)) && !heldByLiveProcess(state)) ||
  (typeof state.body?.owner === "string" && existsSync(doneMarker(file, state.body.owner)));

// Records that an owner left the section without deleting its own body. Another process may have carried
// that body aside and may still write it back, and the marker makes it stale whenever that happens.
function markDone(file: string, owner: string): void {
  try {
    writeFileSync(doneMarker(file, owner), "");
    // a marker is younger than its body, so past the live cap that body is stale by age alone
    const dir = dirname(file);
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${basename(file)}.`) || !name.endsWith(".done")) continue;
      const marker = join(dir, name);
      if (Date.now() - statSync(marker).mtimeMs >= LIVE_LOCK_MAX_MS) unlinkSync(marker);
    }
  } catch {
    // without a marker, a body written back is judged by its pid and age
  }
}

// Takes the lock file out of the way with one rename, then deletes only a body this call wrote. A
// newer owner's lock is put back, so an old owner can never delete it.
function releaseLock(file: string, owner: string): void {
  if (readOwner(file) !== owner) return markDone(file, owner);
  const moved = `${file}.${owner}.released`;
  try {
    renameSync(file, moved);
  } catch {
    return markDone(file, owner); // carried aside or taken over
  }
  let restored = true;
  try {
    // another owner's lock replaced ours between the read and the rename: restore it, never clobbering
    if (readOwner(moved) !== owner) {
      markDone(file, owner);
      writeFileSync(file, readFileSync(moved, "utf8"), { flag: "wx" });
    }
  } catch {
    // a third process re-created the lock first: its file stays, and the newer body keeps its own name
    restored = false;
  }
  if (!restored) return;
  try {
    unlinkSync(moved);
  } catch {
    // already gone
  }
}

export async function withLock<T>(fn: () => Promise<T> | T, opts: LockOptions = {}): Promise<T | "busy"> {
  const dir = opts.dir ?? configDir();
  const file = join(dir, opts.name ?? "sync.lock");
  const owner = randomBytes(8).toString("hex");
  const body = JSON.stringify({ pid: process.pid, machine: machineId(), at: Date.now(), owner } satisfies LockBody);
  mkdirSync(dir, { recursive: true });
  if (!acquireLock(file, owner, body, opts.staleMs ?? STALE_LOCK_MS)) return "busy";
  try {
    return await fn();
  } finally {
    releaseLock(file, owner);
  }
}

// How long a command a person runs waits for the lock before it reports busy.
export const COMMAND_LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 200;

export interface WaitOptions extends LockOptions {
  waitMs: number;
  // Runs once, when the first attempt finds the lock held, with the holder's pid on this machine.
  onWait?: (pid: number | null) => void;
}

// withLock, tried again until waitMs has passed; then "busy" as withLock reports it.
export async function withLockWait<T>(fn: () => Promise<T> | T, opts: WaitOptions): Promise<T | "busy"> {
  const deadline = Date.now() + opts.waitMs;
  for (let tries = 0; ; tries++) {
    const r = await withLock(fn, opts);
    if (r !== "busy" || Date.now() >= deadline) return r;
    if (tries === 0) opts.onWait?.(lockHolderPid(opts));
    await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
  }
}

// For a command a person runs: waits for the lock, and says so once on stderr.
export const withCommandLock = <T>(fn: () => Promise<T> | T, waitMs = COMMAND_LOCK_WAIT_MS): Promise<T | "busy"> =>
  withLockWait(fn, {
    waitMs,
    onWait: (pid) => {
      process.stderr.write(`Another ${NAME} run${pid === null ? "" : ` (pid ${pid})`} holds the lock; waiting up to ${Math.ceil(waitMs / 1000)} s for it.\n`);
    },
  });

// True when this call created the lock. A contender never waits: it either creates the file, takes
// over a lock it read as stale, or reports busy.
function acquireLock(file: string, owner: string, body: string, staleMs: number): boolean {
  try {
    writeFileSync(file, body, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }

  const held = lockState(file);
  if (held === null) {
    // the lock vanished while we read it: compete for the free path instead of claiming a replacement
    try {
      writeFileSync(file, body, { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  }
  if (!lockIsStale(file, held, staleMs)) return false;

  const claimed = `${file}.${owner}.stale`;
  try {
    renameSync(file, claimed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  try {
    const taken = lockState(claimed);
    if (taken === null || !lockIsStale(file, taken, staleMs)) {
      // claimed a lock another process had just taken over: put it back without displacing a newer one
      try {
        writeFileSync(file, readFileSync(claimed, "utf8"), { flag: "wx" });
      } catch {
        // a third process re-created the lock first; it keeps the section
      }
      return false;
    }
    try {
      // no other process can write this body back, so its marker has done its work
      unlinkSync(doneMarker(file, String(taken.body?.owner)));
    } catch {
      // its owner left none
    }
    writeFileSync(file, body, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(claimed);
    } catch {
      // already gone
    }
  }
}
