import { rmSync, writeFileSync } from "node:fs";
import { safeMessage } from "../agents/mcpserver.js";
import { discoverCheckouts } from "../device.js";
import { replaceFileSync } from "../fsedit.js";
import { clearIndexViews, warmIndexViews } from "../gitindex.js";
import { planLinks } from "../render/links.js";
import { planMcp } from "../render/mcp.js";
import { planOverrides } from "../render/overrides.js";
import { pluginStates } from "../render/plugin-state.js";
import { planPlugins } from "../render/plugins.js";
import { externalLabel } from "../inventory.js";
import { appendJournal, utc } from "../journal.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Effect, type NeedsYou, type Result, type Unchanged } from "../output.js";
import { checkControl as externalControl, type Ask } from "../external.js";
import type { Target } from "../policy/reach.js";
import { visible } from "../policy/resolve.js";
import { parseItemId, type Policy } from "../policy/types.js";
import { classifyRemote, commitAndPush, fetchFailureAction, flaggedAction, pull, pushFailureAction, remoteReasonLine, withCommandLock } from "../repo.js";
import { loadState, saveState } from "../state.js";
import { commitPendingEdits, commitSkillEditsNow, countRange, git, readDevice, recordOwnEdits, syncLocked, uncommitted } from "../sync.js";
import {
  EVERYWHERE, commandLine, entryChange, entryLocation, explainAt, expandItems, externalOf, invalid, isWide, listText, loadWorkspace, mentionsItem,
  needs, note, plural, policyPath, policyUnchanged, refused, reloadOf, repoName, resolvedState, result, scopesFor, withFlag, withoutFlag,
  type Invocation, type Scope, type Workspace,
} from "./common.js";
import { findSecret, secretRefusal } from "./secret.js";
import { parsePolicyAt } from "../sources/catalog.js";
import { planDigest } from "./approval.js";

export interface Proposal {
  op: string;
  summary: string;
  items: string[];
  targets: Target[];
  targetAgents?: string[];
  // what the edit asks of its items, for the sensitive, secret and external checks
  ask?: Ask;
  // the item whose entry the Changed lines show before and after
  entry?: string;
  // show the entry as its whole table, not only its reach keys
  entryTable?: boolean;
  edit: (text: string) => string;
  extraEffect?: (state: Effect["state"]) => Effect[];
  alreadyText?: () => string;
  // writes nothing when no selection changes
  noOpIfNoEffect?: boolean;
  skipPlan?: boolean;
  // needs --yes even when no selection changes
  confirm?: boolean;
  libraryExtra?: string[];
  paths?: string[];
  beforeWrite?: () => void;
  undo?: () => void;
  decorate?: (r: Result) => Result;
  // a line the plan and the applied result both add under Next
  hint?: string;
}

const isWorkspace = (w: Workspace | Result): w is Workspace => "policy" in w;

export const busy = (unchanged = `${POLICY_FILE} and harness files`) =>
  refused("sync_busy", {
    effectNote: "None. Another run holds the lock.", unchanged: `${unchanged}. Another ${NAME} run holds the lock`,
    needs: "Wait for it to finish", next: "Retry in a moment",
  });

export const failed = (e: unknown) =>
  refused("command_failed", { effectNote: "None.", unchanged: `${NAME} stopped before writing (${safeMessage(e)})`, needs: "Fix the cause", next: "Retry the command" });

async function pullGuard(): Promise<Result | NeedsYou | null> {
  const loaded = readDevice();
  if (!("device" in loaded)) return null;
  const { repo, device } = loaded.device;
  let r = await pull(repo).catch(() => null);
  if (r?.state === "dirty") {
    const own = await commitPendingEdits(loaded.device).catch((e: unknown) => uncommitted(repo, [POLICY_FILE], e));
    if (own === "committed") r = await pull(repo).catch(() => null);
    else if (own !== "none") {
      return refused("uncommitted_sync_edits", {
        effect: [{ item: "library", agent: "all", scope: `device:${device}`, layer: "git", before: "dirty", after: "dirty", state: "unchanged" }],
        unchanged: `The clone holds edits ${NAME} wrote and could not commit. ${NAME} did not edit, render, or push`,
        needs: own.action, next: `Fix that, then retry`,
      });
    } else {
      const skills = await commitSkillEditsNow(loaded.device);
      if (skills === "committed") r = await pull(repo).catch(() => null);
      else if (skills !== "none") {
        return refused("uncommitted_sync_edits", {
          effect: [{ item: "library", agent: "all", scope: `device:${device}`, layer: "git", before: "dirty", after: "dirty", state: "unchanged" }],
          unchanged: `The clone holds skill edits ${NAME} could not commit. ${NAME} did not edit, render, or push`,
          needs: skills.action, next: `Fix that, then retry`,
        });
      }
    }
  }
  const gitEffect = (s: string): Effect => ({ item: "library", agent: "all", scope: `device:${device}`, layer: "git", before: s, after: s, state: "unchanged" });
  if (r?.state === "dirty") {
    const rows = ((await git(repo, ["status", "--porcelain"])) ?? "").split("\n").filter(Boolean);
    const untracked = rows.filter((l) => l.startsWith("??")).length;
    return refused("dirty_clone", {
      effect: [gitEffect("dirty")],
      unchanged: `The clone has ${plural(rows.length - untracked, "modified file")} and ${plural(untracked, "untracked file")}. ${NAME} did not pull, render, or push`,
      needs: "Commit or move your local changes", next: `Resolve the local changes, then run ${NAME} sync`,
    });
  }
  if (r?.state === "diverged") {
    const ahead = await countRange(repo, ["@{u}..HEAD"]);
    const behind = await countRange(repo, ["HEAD..@{u}"]);
    return refused("diverged_clone", {
      effect: [gitEffect(`ahead ${ahead}, behind ${behind}`)],
      unchanged: `The local and remote branches have different commits. ${NAME} did not merge, render, or push`,
      needs: "Reconcile the branches", next: `Resolve the Git history, then run ${NAME} sync`,
    });
  }
  if (r?.state === "flagged") {
    return refused("flagged_clone", {
      effect: [gitEffect("flagged")],
      unchanged: `The remote changed files git hides your local edits to. ${NAME} did not pull, edit, render, or push`,
      needs: flaggedAction(repo, r.files ?? []), next: `Resolve the local changes, then run ${NAME} sync`,
    });
  }
  return r?.state === "fetch_failed" ? fetchFailureAction(r.detail, repo, `run ${NAME} sync`) : null;
}

export async function mutate(inv: Invocation, fn: (ws: Workspace) => Promise<Result> | Result): Promise<Result> {
  try {
    const r = await withCommandLock(async () => {
      const guard = inv.flags.dryRun ? null : await pullGuard();
      if (guard && "status" in guard) return guard;
      const ws = await loadWorkspace(inv.deps);
      const res = isWorkspace(ws) ? await fn(ws) : ws;
      if (guard && res.status !== "refused" && res.status !== "planned" && !res.needsYou.some((n) => REMOTE_CODES.has(n.reason_code))) {
        res.needsYou.push(guard);
        if (!res.next.length) res.next = [`Fix the items under Needs you, then run ${NAME} sync.`];
      }
      return res;
    }, inv.deps.lockWaitMs);
    return r === "busy" ? busy() : r;
  } catch (e) {
    return failed(e);
  } finally {
    clearIndexViews();
  }
}

export const propose = (inv: Invocation, build: (ws: Workspace) => Proposal | Result | Promise<Proposal | Result>) =>
  mutate(inv, async (ws) => {
    const p = await build(ws);
    return "status" in p ? p : apply(inv, ws, p);
  });

const configState = (item: string, state: string) => {
  if (state === "given") return "enabled";
  if (state === "observed") return state;
  if (state === "unselected" || state === "retired") return "absent";
  return ["mcp", "plugin", "hook"].includes(parseItemId(item)?.kind ?? "") ? "disabled" : "absent";
};

function compact(effects: Effect[]): Effect[] {
  const key = (e: Effect) => `${e.item}|${e.agent}|${e.before}|${e.after}`;
  const user = new Set(effects.filter((e) => e.scope === "user").map(key));
  return effects.filter((e) => e.scope === "user" || !user.has(key(e)));
}

// One row per item, agent and scope whose resolved selection changes.
interface Pair {
  item: string;
  agent: string;
  scope: Scope;
  before: string;
  after: string;
}

function changedPairs(ws: Workspace, after: Policy, items: string[], scopes: Scope[]): Pair[] {
  const out: Pair[] = [];
  for (const item of items) {
    for (const agent of ws.agents) {
      for (const s of scopes) {
        const from = explainAt(ws.policy, item, agent, s);
        const to = explainAt(after, item, agent, s);
        if (from.visible !== to.visible || !!from.observed !== !!to.observed) out.push({ item, agent, scope: s, before: resolvedState(from), after: resolvedState(to) });
      }
    }
  }
  return out;
}

const policyRows = (pairs: Pair[], state: Effect["state"]): Effect[] =>
  pairs.map((p) => ({ item: p.item, agent: p.agent, scope: p.scope.id, layer: "policy", before: p.before, after: p.after, state }));

const configRows = (pairs: Pair[], state: Effect["state"]): Effect[] =>
  pairs.map((p) => ({
    item: p.item, agent: p.agent, scope: p.scope.id, layer: "config",
    before: configState(p.item, p.before), after: configState(p.item, p.after), state,
  }));

export function noChange(ws: Workspace, p: Pick<Proposal, "items" | "targets" | "targetAgents" | "summary">, reason?: string): Result {
  const items = expandItems(ws.policy, p.items);
  const agents = p.targetAgents?.length ? p.targetAgents : ws.agents;
  const scopes = scopesFor(ws, p.targets);
  type Pair = { item: string; agent: string; scope: Scope; e: ReturnType<typeof explainAt> };
  const pairs: Pair[] = [];
  const at = (item: string, agent: string, scope: Scope) => ({ item, agent, scope, e: explainAt(ws.policy, item, agent, scope) });
  for (const item of items) for (const agent of agents) for (const scope of scopes) {
    const pr = at(item, agent, scope);
    if (pr.e.visible || pr.e.entry || pr.e.retired) pairs.push(pr);
  }
  const fallback = scopes.find((s) => s.id === "user") ?? scopes[0];
  if (!pairs.length && fallback) for (const item of items) for (const agent of agents) pairs.push(at(item, agent, fallback));
  const effect = compact(pairs.map(({ item, agent, scope, e }): Effect => {
    const s = resolvedState(e);
    return { item, agent, scope: scope.id, layer: "policy", before: s, after: s, state: "unchanged" };
  }));
  let text = reason;
  if (!text) {
    const decided = pairs.find((x) => x.e.entry);
    if (decided) {
      const ref = decided.e.entry!;
      const who = [...new Set(pairs.filter((x) => x.e.entry?.table === ref.table && x.e.entry.key === ref.key && x.e.visible === decided.e.visible).map((x) => agentLabel(x.agent)))];
      text = `${entryLocation(ws, ref)} already keeps ${decided.item} ${decided.e.visible ? "on" : "off"} for ${listText(who)}. Nothing was written`;
    } else {
      text = `No entry gives ${listText(items)} to this target. Nothing was written`;
    }
  }
  return result("no_change", { effect, unchanged: [note("already_matches", text)] });
}

const singleRepoScope = (t: Target | undefined): string =>
  t?.repos?.length === 1 && !t.repos[0]!.includes("*") ? `repo:${t.repos[0]}` : "everywhere";

function refusals(ws: Workspace, p: Proposal): Result | null {
  const ask = p.ask;
  if (!ask) return null;
  const target = p.targets[0] ?? EVERYWHERE;
  const everywhere = target.repos === null || target.repos.includes("*");
  if (ask.verb === "give" && everywhere) {
    for (const item of ask.items) {
      const parsed = parseItemId(item);
      if (parsed?.kind !== "mcp" || !ws.policy.mcp[parsed.name]?.sensitive) continue;
      const agents = target.agents?.length ? target.agents : ["all"];
      const on = ws.agents.some((a) => visible(ws.policy, item, a, null));
      return refused("sensitive_everywhere", {
        effect: agents.map((agent) => ({ item, agent, scope: "everywhere", layer: "policy", before: on ? "given" : "unselected", after: on ? "given" : "unselected", state: "unchanged" as const })),
        unchanged: `${item} is sensitive. ${NAME} will not give it to everywhere`,
        needs: "Choose named repos and agents", next: "Replace everywhere with those targets, then retry",
      });
    }
  }
  const mcpNames = ask.items.map(parseItemId).filter((x) => x?.kind === "mcp").map((x) => x!.name);
  const secret = mcpNames.length ? findSecret(ws.text, mcpNames) : null;
  if (secret) return secretRefusal(secret, target.agents?.length ? target.agents : ["all"], singleRepoScope(target));
  const owned = new Set([...[...ws.library.keys()].map((n) => `skill:${n}`), ...Object.keys(ws.policy.mcp).map((n) => `mcp:${n}`)]);
  const external = externalOf(ws);
  const refusal = externalControl({ ...ask, items: expandItems(ws.policy, ask.items) }, external, owned, target);
  if (refusal) {
    const entry = external[refusal.entry]!;
    const { state, next } = refusal;
    const named = (target.agents ?? entry.agents).filter((a) => entry.agents.includes(a));
    const agents = named.length ? named : entry.agents.length ? entry.agents : ["all"];
    return refused("external_read_only", {
      effect: agents.map((agent) => ({ item: refusal.item, agent, scope: singleRepoScope(target), layer: "external", before: state, after: state, state: "unchanged" as const })),
      unchanged: `${externalLabel(ws.inventory, refusal.entry)} records this ${refusal.source_kind}. ${NAME} cannot change it`,
      needs: refusal.owner_action, next,
    });
  }
  return null;
}

function needsPlan(ws: Workspace, p: Proposal, after: Policy, items: string[], scopes: Scope[]): boolean {
  if (p.targets.some(isWide)) return true;
  if (items.some((i) => {
    const parsed = parseItemId(i);
    return parsed?.kind === "mcp" && (ws.policy.mcp[parsed.name]?.sensitive || after.mcp[parsed.name]?.sensitive);
  })) return true;
  return scopes.some((s) => items.some((i) =>
    ws.agents.some((a) => visible(ws.policy, i, a, s.repo)) && !ws.agents.some((a) => visible(after, i, a, s.repo))));
}

function otherAgents(ws: Workspace, p: Proposal, effect: Effect[]) {
  const hit = new Set(effect.map((e) => e.agent));
  const rest = ws.agents.filter((a) => !hit.has(a));
  if (!effect.length) return [note("no_effect", "Every agent selection. No entry resolves differently")];
  const out: Unchanged[] = [];
  const ids = (xs: string[]) => xs.map((a) => `agent:${a}`);
  const outside = rest.filter((a) => p.targetAgents?.length && !p.targetAgents.includes(a));
  const matched = rest.filter((a) => !p.targetAgents?.length || p.targetAgents.includes(a));
  if (outside.length) out.push(note("not_targeted", `${listText(outside.map(agentLabel))}. ${outside.length === 1 ? "It is not" : outside.length === 2 ? "Neither is" : "None is"} a target of this edit`, ids(outside)));
  if (matched.length) out.push(note("already_matches", `${listText(matched.map(agentLabel))}. ${matched.length === 1 ? "Its" : "Their"} selection already matched`, ids(matched)));
  return out;
}

function planned(inv: Invocation, effect: Effect[], needsYes: boolean, hint?: string): Result {
  const hints = hint ? [hint] : [];
  if (inv.flags.dryRun) {
    const dry = withoutFlag(inv.argv, "--dry-run");
    const argv = needsYes ? withFlag(dry, "--yes") : dry;
    return result("planned", {
      changedText: "Nothing. This is a dry run.", effect,
      unchanged: [note("dry_run", `${POLICY_FILE} and harness files. --dry-run writes nothing`)], next: [...hints, commandLine(argv)],
      plannedExit: needsYes ? 2 : 0,
    });
  }
  const n = effect.length;
  return result("planned", {
    changedText: "Nothing. This is a plan.", effect,
    unchanged: [note("confirmation_required", `${POLICY_FILE} and harness files. This change needs --yes`)],
    needsYou: [needs("confirmation_required", n === 1 ? "Review this effect" : `Review these ${n} effects`)],
    next: [...hints, commandLine(withFlag(inv.argv, "--yes"))],
  });
}

function writeAtomic(file: string, text: string, stillCurrent: () => boolean): boolean {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    if (replaceFileSync(tmp, file, { stillCurrent })) return true;
    rmSync(tmp, { force: true });
    return false;
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

async function apply(inv: Invocation, ws: Workspace, p: Proposal): Promise<Result> {
  const pre = refusals(ws, p);
  if (pre) return pre;
  let next: string;
  try {
    next = p.edit(ws.text);
  } catch (e) {
    return invalid((e as Error).message, POLICY_FILE);
  }
  if (next === ws.text) return noChange(ws, p, p.alreadyText?.());
  const parsed = parsePolicyAt(ws.repo, next, p.libraryExtra ?? []);
  if (parsed.errors.length) return invalid(parsed.errors[0]!.message, parsed.errors[0]!.location);
  const after = parsed.policy;
  const items = expandItems(after, expandItems(ws.policy, p.items));
  // An entry decides its item everywhere, so an edit can move cells outside the target.
  const scopes = scopesFor(ws, [...p.targets, EVERYWHERE]);
  const pairs = changedPairs(ws, after, items, scopes);
  if (!pairs.length && p.noOpIfNoEffect) return noChange(ws, p);
  const rows = (state: Effect["state"]): Effect[] =>
    compact([...policyRows(pairs, state), ...configRows(pairs, state), ...(p.extraEffect?.(state) ?? [])]);
  const draft = structuredClone(loadState());
  const checkouts = await discoverCheckouts(ws.device);
  const target = { scope: "all" as const, checkouts };
  await warmIndexViews(checkouts.flatMap((c) => c.worktrees));
  const pluginState = pluginStates(after, ws.device, draft, inv.deps.env);
  const links = await planLinks(after, ws.device, target, draft, inv.deps.env, pluginState);
  const mcp = await planMcp(after, ws.device, target, draft, { env: inv.deps.env, getSecret: inv.deps.getSecret });
  const overrides = await Promise.all(checkouts.map((co) => planOverrides(after, ws.device, co, draft, inv.deps.env, pluginState)));
  const inventory = ws.inventory[ws.device.device] ?? { device: ws.device.device, observedAt: "", plugins: [], external: {} };
  const plugins = await Promise.all([null, ...checkouts].map((checkout) =>
    planPlugins({ policy: after, inventory, registry: ws.registry, agents: ws.agents, state: draft, checkout, env: inv.deps.env })));
  const cannot = [...links.needsYou, ...mcp.needsYou, ...[...overrides, ...plugins].flatMap((o) => o.needsYou)].filter((n) =>
    n.reason_code === "cannot_enforce" && pairs.some((pair) =>
      (!n.agent || n.agent === pair.agent) && (!n.scope || n.scope === pair.scope.id) &&
      (mentionsItem(n.action, pair.item) || mentionsItem(n.action, pair.item.replace(/^[a-z]+:/, "")))));
  if (cannot.length) return result("refused", {
    effect: rows("unchanged").map((e) => ({ ...e, after: e.before })),
    unchanged: [note("cannot_enforce", `${POLICY_FILE} and harness files. The requested selection cannot be enforced; nothing was written`)],
    needsYou: cannot, next: [`Fix the items under Needs you, then retry.`],
  });
  const wide = !p.skipPlan && (!!p.confirm || needsPlan(ws, p, after, items, scopes));
  const digest = inv.approval && planDigest(inv.argv, rows("planned"), after, items);
  if (digest) inv.approval!.seen?.(digest);
  if (inv.flags.dryRun || (wide && !inv.flags.yes)) return planned(inv, rows("planned"), wide, p.hint);
  // The plan after the pull is not the one confirmed: hand it back to confirm instead of writing.
  if (inv.approval?.expect !== undefined && inv.approval.expect !== digest) {
    return planned({ ...inv, argv: withoutFlag(inv.argv, "--yes"), flags: { ...inv.flags, yes: false } }, rows("planned"), true, p.hint);
  }

  const current = () => policyUnchanged(ws);
  try {
    p.beforeWrite?.();
    if (!current() || !writeAtomic(policyPath(ws), next, current)) {
      p.undo?.();
      return refused("policy_changed", {
        effectNote: "None.", unchanged: `${POLICY_FILE} changed while this command ran. ${NAME} did not write over it`,
        needs: "Check the new content", next: "Retry the command",
      });
    }
  } catch (e) {
    p.undo?.();
    return failed(e);
  }
  const effect = rows("applied");
  let base = result("applied", {
    changed: [{ operation: p.op, item: p.items.join(", "), summary: p.summary, ...(p.entry ? { entry: entryChange(ws.text, next, p.entry, p.entryTable) } : {}) }], effect,
    unchanged: otherAgents(ws, p, effect),
    ...(effect.length ? {} : { effectNote: "None. No agent or scope resolves differently." }),
  });
  if (p.decorate) base = p.decorate(base);
  const done = refineConfig(await commitAndRender(inv, ws, `${NAME}: ${p.summary}`, p.paths ?? [], base), pairs);
  return p.hint ? { ...done, next: [...done.next, p.hint] } : done;
}

// A3: config rows come from what the renderers actually wrote. A destination that failed stays unchanged.
export function refineConfig(res: Result, pairs: Pair[] = []): Result {
  const rendered = res.rendered?.effect ?? [];
  const needs = res.rendered?.needsYou ?? [];
  const kept: Effect[] = [];
  for (const row of res.effect) {
    if (row.layer !== "config") {
      kept.push(row);
      continue;
    }
    const pair = pairs.find((p) => p.item === row.item && p.agent === row.agent && p.scope.id === row.scope);
    const hit = rendered.find((e) => e.layer === "config" && e.item === row.item && e.agent === row.agent && e.scope === row.scope);
    // An unchanged or conflicting observation is not a write: keep the renderer's before and after.
    if (hit) {
      const state: Effect["state"] = hit.state === "applied" ? "applied" : "unchanged";
      kept.push({ ...row, before: hit.before, after: hit.after, state });
      continue;
    }
    if (!pair) {
      kept.push(row);
      continue;
    }
    // Renderers name a server without its prefix: "claude mcp could not update exa".
    const bare = row.item.replace(/^[a-z]+:/, "");
    const failed = res.rendered?.outcomes?.some((o) => o.state === "failed" && o.agent === row.agent && o.scope === row.scope && (!o.item || o.item === row.item));
    if (failed || needs.some((n) => mentionsItem(n.action, row.item) || mentionsItem(n.action, bare))) kept.push({ ...row, after: row.before, state: "unchanged" });
  }
  // Completed config writes for items this command did not edit belong to the same run.
  const seen = new Set(kept.map((e) => `${e.layer}|${e.item}|${e.agent}|${e.scope}`));
  const applied = rendered.filter((e) => e.state === "applied" && !seen.has(`${e.layer}|${e.item}|${e.agent}|${e.scope}`));
  return { ...res, effect: compact([...kept, ...applied]) };
}

const REMOTE_CODES = new Set(["fetch_failed", "push_auth", "push_rejected"]);
const SYNC_OWN_OPS = new Set(["adopt", "give", "capture", "source_follow"]);
function pushFailed(inv: Invocation, ws: Workspace, res: Result, short: string, reason: string | undefined) {
  const kind = classifyRemote(reason);
  try {
    const blocked = appendJournal([{
      timestamp: utc((inv.deps.clock ?? (() => new Date()))()), event: "push_rejected", item: "library", agent: "all",
      scope: `device:${ws.device.device}`, layer: "git", before: `local:${short}`, after: `local:${short}`, reason_code: kind,
    }]);
    if (blocked) res.needsYou.push(blocked);
  } catch {
    // the journal is history only
  }
  if (kind === "offline") res.unchanged.push(note("push_pending", `Commit ${short} waits for the remote (${remoteReasonLine(reason)}); the next sync pushes it`));
  else res.needsYou.push(pushFailureAction(kind, short, reason, ws.repo, `run ${NAME} sync`));
}

export async function commitAndRender(inv: Invocation, ws: Workspace, message: string, paths: string[], res: Result): Promise<Result> {
  const files = [POLICY_FILE, ...paths];
  try {
    const push = await commitAndPush(ws.repo, message, files);
    res.commit = push.commit;
    res.pushed = push.pushed;
    if (!push.pushed) pushFailed(inv, ws, res, push.commit.slice(0, 7), push.reason);
  } catch (e) {
    try {
      const state = loadState();
      recordOwnEdits(ws.repo, state, true, paths);
      const blocked = saveState(state);
      if (blocked) res.needsYou.push(blocked);
    } catch {
      // the next sync reports the dirty clone instead
    }
    res.needsYou.push(uncommitted(ws.repo, files, e));
  }
  const rendered = await syncLocked({ scope: "all", quiet: true }, inv.deps, ws.device);
  const own = rendered.effect.filter((e) => e.layer !== "config");
  const ownItems = new Set(own.map((e) => e.item));
  res.changed.push(...rendered.changed.filter((c) => SYNC_OWN_OPS.has(c.operation) && ownItems.has(c.item)));
  res.effect.push(...own);
  const seen = new Set(res.needsYou.map((n) => `${n.reason_code}|${n.action}`));
  for (const n of rendered.needsYou) {
    if (n.reason_code === "uncommitted_sync_edits" && res.needsYou.some((x) => x.reason_code === n.reason_code)) continue;
    if (REMOTE_CODES.has(n.reason_code) && res.needsYou.some((x) => REMOTE_CODES.has(x.reason_code))) continue;
    if (!seen.has(`${n.reason_code}|${n.action}`)) res.needsYou.push(n);
  }
  res.rendered = { status: rendered.status, effect: rendered.effect, needsYou: rendered.needsYou, outcomes: rendered.render };
  if (rendered.status === "conflict") res.status = "conflict";
  restartNotes(ws, res, rendered.effect);
  if (res.needsYou.length && !res.next.length) res.next = [`Fix the items under Needs you, then run ${NAME} sync.`];
  return res;
}

// A6: an agent that does not reload live needs a restart before the change is visible.
function restartNotes(ws: Workspace, res: Result, rendered: Effect[]) {
  const said = new Set<string>();
  for (const e of rendered) {
    if (e.layer !== "config" || e.state !== "applied" || parseItemId(e.item)?.kind !== "mcp") continue;
    if (e.agent === "all" || reloadOf(ws.registry[e.agent]) === "live") continue;
    const where = e.scope.startsWith("repo:") ? ` in ${repoName(ws, e.scope.slice(5))}` : "";
    const key = `${e.agent}|${e.scope}`;
    if (said.has(key)) continue;
    said.add(key);
    res.needsYou.push(needs("restart_required", `Restart ${agentLabel(e.agent)}${where}`, { agent: e.agent, scope: e.scope }));
  }
  if (said.size && res.needsYou.every((n) => n.reason_code === "restart_required")) {
    const first = res.needsYou[0]!;
    const where = first.scope?.startsWith("repo:") ? ` in ${repoName(ws, first.scope.slice(5))}` : "";
    res.next = [`Restart ${agentLabel(first.agent ?? "all")}${where}, then check its MCP list.`];
  }
}
