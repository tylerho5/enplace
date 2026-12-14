import { existsSync } from "node:fs";
import { checkoutAt, type Checkout } from "../device.js";
import { normalizeRemote } from "../identity.js";
import { externalFiles, externalUnion } from "../inventory.js";
import { formatLogLine, log, logResult, type LogLine } from "../journal.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Effect, type Result } from "../output.js";
import { explain, matrix, repoChoice, sourceMode, sourcesOf, type Explanation, type RepoChoice } from "../policy/resolve.js";
import { parseItemId, USER_SCOPE } from "../policy/types.js";
import { redactUrl } from "../redact.js";
import { checkExport, exportPatch, resolveExport } from "../render/exports.js";
import { shipsFor } from "../ships.js";
import { sourceCatalog } from "../sources/catalog.js";
import { planSync, status } from "../status.js";
import { sync } from "../sync.js";
import {
  checkAgents, checkItem, entryLocation, expandItems, externalOf, listText, loadWorkspace, note, refused, resolveRepo, resolvedState, result,
  scopeLabel, seenRepos, usage, type Invocation, type Scope, type Workspace,
} from "./common.js";

const isWorkspace = (w: Workspace | Result): w is Workspace => "policy" in w;

function externalNote(ws: Workspace, item: string): string {
  const hit = Object.entries(externalOf(ws)).find(([, e]) => e.provides.includes(item));
  if (!hit) return "";
  const files = externalFiles(ws.inventory, hit[0]);
  return `. ${listText(files)} ${files.length === 1 ? "records" : "record"} ${hit[0]}, owned by ${hit[1].owner ?? "its source"}`;
}

function sourceOrigin(ws: Workspace, alias: string): string {
  const repo = ws.policy.sources[alias]!.repo;
  const id = normalizeRemote(repo).toLowerCase();
  const seen = seenRepos().find(([seenId, path]) => seenId.toLowerCase() === id && existsSync(path))?.[1];
  const checkout = ws.checkouts.find((c) => c.identity?.toLowerCase() === id)?.path ?? seen;
  const url = redactUrl(repo);
  return checkout ? `${url}, local checkout ${checkout}` : url;
}

function reason(ws: Workspace, item: string, agent: string, scope: Scope, e: Explanation): string {
  if (e.retired) return `${POLICY_FILE} [skills] retires ${item}. A retired skill is off everywhere`;
  const where = `${agentLabel(agent)} in ${scopeLabel(ws, scope.id)}`;
  let text: string;
  if (e.excluded) text = `${entryLocation(ws, e.entry!)} excludes ${item.slice("skill:".length)}, so it is off for ${where}`;
  else if (e.entry) text = `${entryLocation(ws, e.entry)}, so ${item} is ${e.visible ? "on" : "off"} for ${where}`;
  else if (e.observed) text = `No entry names ${item}. ${NAME} leaves it as ${agentLabel(agent)} has it`;
  else text = `No entry names ${item}, so nothing selects it for ${where}`;
  if (item.startsWith("hook:") && scope.repo !== null) text += ". A hook is delivered to each agent's user-level hooks, so no repo scope has it";
  if (item.startsWith("skill:")) {
    const name = item.slice("skill:".length);
    const aliases = sourcesOf(ws.policy, name);
    for (const alias of aliases) {
      const src = ws.policy.sources[alias]!;
      const origin = sourceOrigin(ws, alias);
      if (sourceMode(ws.policy, alias, agent) === "native") {
        text += `. ${agentLabel(agent)} loads it through the native install of source:${alias} (${origin})`;
        continue;
      }
      text += `. It comes from source:${alias} (${origin}) at ${src.pin.slice(0, 7)}${src.follow ? `, which follows ${src.ref}` : ""}`;
      const dir = sourceCatalog(ws.policy)[alias]?.skills.get(name);
      if (dir) text += `. Its files are in ${dir}`;
    }
    const dir = aliases.length ? undefined : ws.library.get(name);
    if (dir) text += `. Its files are in ${dir}`;
  }
  return text + externalNote(ws, item);
}

// The repo's checkouts the planners render: under the search roots, or one a session started in.
async function checkoutsOf(ws: Workspace, repo: string): Promise<Checkout[]> {
  const same = (id: string | null) => !!id && id.toLowerCase() === repo.toLowerCase();
  const found = ws.checkouts.filter((c) => same(c.identity));
  if (found.length) return found;
  const seen = seenRepos().find(([id]) => same(id))?.[1];
  const co = seen ? await checkoutAt(seen).catch(() => null) : null;
  return co ? [co] : [];
}

const CHOICE: Record<RepoChoice, (agent: string) => string> = {
  subscribe: (a) => `${a} uses the repo's copy there (subscribe)`,
  override: (a) => `${a} uses yours there and the repo's is hidden (override)`,
  disable: (a) => `it is off for ${a} there, the repo's copy too (disable)`,
};

function choiceText(ws: Workspace, item: string, agent: string, scope: Scope, choice: RepoChoice | null, e: Explanation): string {
  const name = item.slice(item.indexOf(":") + 1);
  const ships = `. ${scopeLabel(ws, scope.id)} ships its own ${name}, and `;
  if (choice) return ships + CHOICE[choice](agentLabel(agent));
  return ships + `${agentLabel(agent)} uses it as the repo ships it, since ${e.retired ? "a retired skill leaves the repo's copy alone" : "no entry names it"} (none)`;
}

async function scopeOf(ws: Workspace, repo?: string): Promise<Scope | Result> {
  if (!repo) return { id: "user", repo: null };
  const ref = await resolveRepo(ws, repo);
  return "identity" in ref ? { id: `repo:${ref.identity}`, repo: ref.identity } : ref;
}

export async function explainCommand(inv: Invocation, item: string, f: { agent?: string[]; repo?: string }): Promise<Result> {
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  const bad = checkItem(ws, item) ?? checkAgents(ws, f.agent ?? []);
  if (bad) return bad;
  const scope = await scopeOf(ws, f.repo);
  if ("status" in scope) return scope;
  const agents = f.agent?.length ? f.agent : ws.agents;
  const effect: Effect[] = [];
  const groups = new Map<string, string[]>();
  const repo = !scope.repo || scope.repo === USER_SCOPE || scope.repo.includes("*") || ws.policy.groups[scope.repo] ? null : scope.repo;
  const checkouts = repo ? await checkoutsOf(ws, repo) : [];
  const recorded = externalUnion(ws.inventory);
  for (const it of expandItems(ws.policy, [item])) {
    const kind = parseItemId(it)?.kind;
    for (const agent of agents) {
      const e = explain(ws.policy, it, agent, scope.repo);
      const s = resolvedState(e);
      effect.push({ item: it, agent, scope: scope.id, layer: "policy", before: s, after: s, state: "unchanged" });
      let why = reason(ws, it, agent, scope, e);
      if (repo && (kind === "skill" || kind === "mcp") && (await shipsFor(ws.registry[agent]!, agent, repo, checkouts, recorded)).has(it)) {
        why += choiceText(ws, it, agent, scope, repoChoice(ws.policy, it, agent, repo, true), e);
      }
      groups.set(why, [...(groups.get(why) ?? []), agentLabel(agent)]);
    }
  }
  const unchanged = [...groups].map(([why, who]) => note("explained", groups.size === 1 ? why : `${listText([...new Set(who)])}: ${why}`));
  return result("no_change", { changedText: "Nothing. Explain is read-only.", effect, unchanged });
}

export async function matrixCommand(inv: Invocation, f: { agent?: string; repo?: string }): Promise<Result> {
  if (f.agent && f.repo) return usage("Use --repo or --agent, not both.");
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  let axis: { repo: string | null } | { agent: string };
  if (f.agent) {
    const bad = checkAgents(ws, [f.agent]);
    if (bad) return bad;
    axis = { agent: f.agent };
  } else {
    const scope = await scopeOf(ws, f.repo);
    if ("status" in scope) return scope;
    axis = { repo: scope.repo };
  }
  const m = matrix(ws.policy, axis);
  const effect: Effect[] = [];
  for (const row of m.rows) {
    m.columns.forEach((col, i) => {
      const agent = "agent" in axis ? axis.agent : col;
      const repo = "agent" in axis ? (col === "user" ? null : col) : axis.repo;
      const s = resolvedState(explain(ws.policy, row.item, agent, repo));
      const cell = row.cells[i]!;
      effect.push({
        item: row.item, agent, scope: repo ? `repo:${repo}` : "user", layer: "policy", before: s, after: s, state: "unchanged",
        reason: cell.entry ? entryLocation(ws, cell.entry) : "No entry selects it",
      });
    });
  }
  return result("no_change", {
    changedText: "Nothing. Matrix is read-only.", effectView: "table", effect,
    unchanged: [note("matrix", `Rows show the ${POLICY_FILE} resolution. Rendered config was not checked`)],
  });
}

export async function logCommand(since?: string): Promise<{ result: Result; events: LogLine[] }> {
  let date: Date | undefined;
  if (since) {
    date = new Date(since);
    if (Number.isNaN(date.getTime())) return { result: usage(`--since needs a date or time, such as 2026-11-01; got ${since}.`), events: [] };
  }
  return { result: logResult(), events: await log(date ? { since: date } : {}) };
}

export const formatEvents = (events: LogLine[]) => events.map(formatLogLine);

export interface PatchResult {
  result: Result;
  patch: string;
}

// A13: the patch status points at, for the user to open a PR in the repo holding the export.
export async function exportPatchCommand(inv: Invocation, input: string, f: { repo?: string }): Promise<PatchResult | Result> {
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  const item = input.replace(/^skill:/, "");
  const bad = checkItem(ws, `skill:${item}`);
  if (bad) return bad;
  const exports = Object.entries(ws.policy.exports).filter(([, skills]) => item in skills);
  if (!exports.length) {
    return refused("export_missing", {
      effectNote: "None. No export to update.", unchanged: `${POLICY_FILE} [exports] has no copy of skill:${item}`,
      needs: "Name an exported skill, or export it first", next: `Run ${NAME} status to see the exports`,
    });
  }
  const ref = f.repo ? await resolveRepo(ws, f.repo) : exports.length === 1 ? await resolveRepo(ws, exports[0]![0]) : null;
  if (ref && !("identity" in ref)) return ref;
  const identity = ref?.identity;
  if (!identity) {
    return usage(`Name the repo holding the exported copy with --repo; ${POLICY_FILE} [exports] lists ${listText(exports.map(([name]) => name))}.`);
  }
  const co = ws.checkouts.find((c) => c.identity === identity || c.path === identity);
  if (!co) {
    return refused("export_repo_missing", {
      effectNote: "None. No checkout for that repo.", unchanged: `No checkout under the search roots has identity ${identity}`,
      needs: "Open the repo on this device, or sync where it lives", next: `Run ${NAME} status to check the search roots`,
    });
  }
  const entry = { skill: item, mode: exports.find(([name]) => name === identity)?.[1][item] ?? "mirror" };
  const resolved = resolveExport(entry, ws.library, co.path);
  if (!resolved) {
    return refused("export_missing", {
      effectNote: "None. No exported copy on disk.", unchanged: `${co.path} has no exported copy of skill:${item}`,
      needs: "Check where the export lives", next: `Run ${NAME} status`,
    });
  }
  const state = await checkExport(entry, ws.library, co.path);
  const patch = await exportPatch(resolved);
  const scope = `repo:${co.identity ?? co.path}`;
  const effect: Effect[] = [{ item: `skill:${item}`, agent: "all", scope, layer: "source", before: state, after: state, state: "unchanged" }];
  if (!patch) {
    return {
      patch,
      result: result("no_change", {
        changedText: "Nothing. Export patch is read-only.", effect,
        unchanged: [note("in_sync", `The copy of ${item} in ${scopeLabel(ws, scope)} matches the library`)],
      }),
    };
  }
  return {
    patch,
    result: result("no_change", {
      changedText: "Nothing. Export patch is read-only.", effect,
      unchanged: [note("export_patch", `The patch below brings ${item} in ${scopeLabel(ws, scope)} up to the library master`)],
      next: [`Apply the patch in ${scopeLabel(ws, scope)} and open a PR.`],
    }),
  };
}

export const statusCommand = (inv: Invocation) => status(inv.deps);

// A11: --dry-run previews the sync with the same planners and writes nothing.
export const syncCommand = (inv: Invocation, here: boolean) =>
  inv.flags.dryRun ? planSync(inv.deps, { scope: here ? "here" : "all", withCwd: !here }) : sync({ scope: here ? "here" : "all", quiet: false, withCwd: !here }, inv.deps);
