import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { safeMessage } from "../agents/mcpserver.js";
import { activeAgents, loadRegistry, type AgentDef } from "../agents/registry.js";
import { checkoutAt, discoverCheckouts, listLibrary, type Checkout, type Device } from "../device.js";
import { normalizeRemote, repoMatches } from "../identity.js";
import { externalUnion, nativeSourceOf, readInventories, type DeviceInventory, type PluginEntry } from "../inventory.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Effect, type NeedsYou, type Result, type Status, type Unchanged } from "../output.js";
import { entrySource } from "../policy/edit.js";
import type { Target } from "../policy/reach.js";
import { entryRef, entryText, expandItems, explain, literalRepos, type EntryRef, type Explanation } from "../policy/resolve.js";
import { USER_SCOPE, parseItemId, type External, type Policy } from "../policy/types.js";
import { loadState, seenCheckouts } from "../state.js";
import { readDevice, type SyncDeps } from "../sync.js";
import type { Approval } from "./approval.js";
import { findSecret, secretRefusal } from "./secret.js";
import { parsePolicyAt } from "../sources/catalog.js";

export interface Flags {
  json: boolean;
  dryRun: boolean;
  yes: boolean;
}

export interface Invocation {
  argv: string[];
  flags: Flags;
  deps: SyncDeps;
  approval?: Approval;
}

export interface Workspace {
  device: Device;
  repo: string;
  text: string;
  policy: Policy;
  library: Map<string, string>;
  checkouts: Checkout[];
  registry: Record<string, AgentDef>;
  agents: string[];
  repos: KnownRepo[];
  inventory: Record<string, DeviceInventory>;
  cwd: string;
  platform: NodeJS.Platform;
}

export interface KnownRepo {
  identity: string;
  names: string[];
}

export const policyPath = (ws: { repo: string }) => join(ws.repo, POLICY_FILE);

export const policyUnchanged = (ws: { repo: string; text: string }) => readFileSync(policyPath(ws), "utf8") === ws.text;

export const result = (status: Status, p: Partial<Result> = {}): Result => ({
  status, changed: [], effect: [], unchanged: [], needsYou: [], next: [], ...p,
});

const dot = (s: string) => (s.endsWith(".") ? s : `${s}.`);

export const note = (reason_code: string, text: string, items: string[] = []): Unchanged =>
  ({ items, reason_code, reason: text.replace(/\.$/, ""), text: dot(text) });

export const needs = (reason_code: string, action: string, extra: Partial<NeedsYou> = {}): NeedsYou =>
  ({ reason_code, action: dot(action), ...extra });

export function refused(reason_code: string, p: { effect?: Effect[]; effectNote?: string; unchanged: string; needs: string; next: string }): Result {
  return result("refused", {
    effect: p.effect ?? [], ...(p.effectNote ? { effectNote: p.effectNote } : {}),
    unchanged: [note(reason_code, p.unchanged)], needsYou: [needs(reason_code, p.needs)], next: [dot(p.next)],
  });
}

export const usage = (message: string) =>
  refused("usage", { effectNote: "The request is incomplete. No target was resolved.", unchanged: `${POLICY_FILE} and harness files. ${message}`, needs: "Fix the command", next: `Run ${NAME} --help` });

export function unknown(kind: string, input: string, suggestion: string | null, where = `the ${kind} definitions in ${POLICY_FILE}`): Result {
  return refused(`unknown_${kind}`, {
    effectNote: `The request has an unknown ${kind}. No target was resolved.`,
    unchanged: `${POLICY_FILE} and harness files. Unknown ${kind}: ${input}. ${suggestion ? `Closest match: ${suggestion}.` : "No close match."}`,
    needs: `Confirm the intended ${kind}`,
    next: suggestion ? `Use ${suggestion} and retry` : `Check ${where}`,
  });
}

export function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

export function closest(input: string, candidates: string[]): string | null {
  const limit = Math.max(2, Math.floor(input.length / 4));
  let best: [number, string] | null = null;
  for (const c of new Set(candidates)) {
    const d = distance(input.toLowerCase(), c.toLowerCase());
    if (d <= limit && (!best || d < best[0])) best = [d, c];
  }
  return best?.[1] ?? null;
}

export const listText = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function seenRepos(): [string, string][] {
  try {
    return seenCheckouts(loadState());
  } catch {
    return [];
  }
}

function knownRepos(policy: Policy, checkouts: Checkout[], seen: [string, string][]): KnownRepo[] {
  const byId = new Map<string, Set<string>>();
  const add = (id: string, name?: string) => {
    const key = normalizeRemote(id);
    const set = byId.get(key) ?? new Set<string>();
    if (name) set.add(name);
    byId.set(key, set);
  };
  const literal = (r: string) => !r.includes("*") && r.includes("/");
  for (const [name, repos] of Object.entries(policy.groups)) {
    const ids = repos.filter(literal);
    ids.forEach((r) => add(r, ids.length === 1 ? name : undefined));
  }
  for (const r of literalRepos(policy)) add(r);
  for (const c of checkouts) if (c.identity) add(c.identity, basename(c.path));
  for (const [id, path] of seen) add(id, basename(path));
  return [...byId].map(([identity, names]) => ({ identity, names: [...names].sort() })).sort((a, b) => a.identity.localeCompare(b.identity));
}

export async function loadWorkspace(deps: SyncDeps): Promise<Workspace | Result> {
  const loaded = readDevice();
  if (!("device" in loaded)) {
    const why = "reason" in loaded.result ? loaded.result.reason : loaded.result.action;
    return refused(loaded.missing ? "device_missing" : "device_invalid", {
      effectNote: "None. This device is not set up.", unchanged: `${POLICY_FILE} and harness files. ${why}`,
      needs: "Set up this device", next: `Run ${NAME} install-device`,
    });
  }
  const device = loaded.device;
  let text: string;
  try {
    text = readFileSync(join(device.repo, POLICY_FILE), "utf8");
  } catch (e) {
    return refused("policy_unreadable", { effectNote: "None.", unchanged: `Could not read ${POLICY_FILE} (${safeMessage(e)})`, needs: `Fix ${join(device.repo, POLICY_FILE)}`, next: "Fix the file, then retry" });
  }
  const library = listLibrary(device.repo);
  const parsed = parsePolicyAt(device.repo, text);
  if (parsed.errors.length) {
    const secret = findSecret(text);
    return secret ? secretRefusal(secret, ["all"], "everywhere") : invalid(parsed.errors[0]!.message, parsed.errors[0]!.location);
  }
  const checkouts = await discoverCheckouts(device).catch(() => []);
  const registry = loadRegistry(parsed.policy, deps.env ?? process.env);
  return {
    device, repo: device.repo, text, policy: parsed.policy, library, checkouts, registry,
    agents: activeAgents(parsed.policy).filter((a) => registry[a]),
    repos: knownRepos(parsed.policy, checkouts, seenRepos()),
    inventory: readInventories(device.repo),
    cwd: deps.cwd ?? process.cwd(), platform: deps.platform ?? process.platform,
  };
}

export const invalid = (message: string, location: string) =>
  refused("policy_invalid", {
    effectNote: "None. The policy did not parse.", unchanged: `${POLICY_FILE} has an error at ${location}: ${message}`,
    needs: `Fix ${POLICY_FILE}`, next: "Fix the file, then retry",
  });

export const repoName = (ws: Workspace, identity: string) => ws.repos.find((r) => r.identity === identity)?.names[0] ?? identity;

export function scopeLabel(ws: Workspace, scope: string): string {
  return scope.startsWith("repo:") ? repoName(ws, scope.slice(5)) : scope;
}

const scopeText = (ws: Workspace, t: string) =>
  t === USER_SCOPE ? "user scope" : t.includes("*") || ws.policy.groups[t] ? t : repoName(ws, normalizeRemote(t));

export function targetLabel(ws: Workspace, t: Target): string {
  const agents = t.agents?.length ? listText(t.agents.map(agentLabel)) : "";
  const where = t.repos === null ? "everywhere" : listText(t.repos.map((r) => scopeText(ws, r)));
  if (!agents) return where;
  return where === "everywhere" ? `${agents} everywhere` : `${agents} in ${where}`;
}

// The line an entry starts on: its [table.key] header, or its key line inside [skills] or [plugins].
export function entryLine(text: string, ref: EntryRef): number | null {
  const lines = text.split("\n").map((l) => l.trim());
  const keys = [ref.key, JSON.stringify(ref.key)];
  const opens = (l: string, head: string) => l.startsWith(head) && /^(#|$)/.test(l.slice(head.length).trim());
  const hit = lines.findIndex((l) => keys.some((k) => opens(l, `[${ref.table}.${k}]`)));
  if (hit >= 0) return hit + 1;
  const table = lines.findIndex((l) => opens(l, `[${ref.table}]`));
  if (table < 0) return null;
  for (let i = table + 1; i < lines.length && !lines[i]!.startsWith("["); i++) {
    if (keys.some((k) => lines[i]!.startsWith(k) && lines[i]!.slice(k.length).trim().startsWith("="))) return i + 1;
  }
  return null;
}

// "enplace.toml:12 (skills.x reaches every agent except claude everywhere)".
export function entryLocation(ws: Pick<Workspace, "text" | "policy">, ref: EntryRef): string {
  const line = entryLine(ws.text, ref);
  return `${POLICY_FILE}${line ? `:${line}` : ""} (${entryText(ws.policy, ref)})`;
}

// Before and after text of the entry an edit changed, for the Changed lines.
export const entryChange = (before: string, after: string, item: string, whole = false) =>
  ({ before: entrySource(before, item, whole), after: entrySource(after, item, whole) });

export const externalOf = (ws: Pick<Workspace, "inventory">): Record<string, Readonly<External>> => externalUnion(ws.inventory);

// Whether a needs-you action talks about this item, for pairing failures with their effect row.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const mentionsItem = (text: string, item: string) => new RegExp(`(^|[\\s(,])${escapeRe(item)}(?=$|[\\s.,;:)])`).test(text);

export const reloadOf = (def: AgentDef | undefined): "live" | "session" => def?.reload ?? "session";

export function resolvedState(e: Explanation): string {
  if (e.retired) return "retired";
  if (e.visible) return "given";
  if (e.observed) return "observed";
  if (e.excluded) return "excluded";
  return e.entry ? "off" : "unselected";
}

type Install = { device: string; p: PluginEntry };

const installs = (ws: Pick<Workspace, "inventory">): Install[] =>
  Object.values(ws.inventory).flatMap((inv) => inv.plugins.filter((p) => !nativeSourceOf(p)).map((p) => ({ device: inv.device, p })));

// A name is ambiguous when one agent on one device has it from two marketplaces; only then does it take the qualified form.
const ambiguous = (own: Install[], name: string) => {
  const hits = own.filter((h) => h.p.name === name);
  return hits.some((a) => hits.some((b) => a.device === b.device && a.p.agent === b.p.agent && a.p.marketplace !== b.p.marketplace));
};

const qualifiedForms = (own: Install[], name: string) =>
  [...new Set(own.flatMap((h) => (h.p.name === name && h.p.marketplace !== null ? [`plugin:${name}@${h.p.marketplace}`] : [])))].sort();

function pluginItems(ws: Workspace): string[] {
  const own = installs(ws);
  return [...new Set(own.map((h) => h.p.name))].flatMap((n) => (ambiguous(own, n) ? qualifiedForms(own, n) : [`plugin:${n}`]));
}

export function knownItems(ws: Workspace): string[] {
  const p = ws.policy;
  return [
    ...[...ws.library.keys(), ...Object.keys(p.skills)].map((s) => `skill:${s}`),
    ...Object.keys(p.mcp).map((m) => `mcp:${m}`),
    ...Object.entries(p.sources).flatMap(([alias, s]) => [`source:${alias}`, ...(s.skills ?? []).map((n) => `skill:${n}`)]),
    ...Object.keys(p.reach),
    ...Object.values(externalOf(ws)).flatMap((e) => e.provides),
    ...pluginItems(ws),
  ];
}

// A native-source install is governed by its source. `<name>@<marketplace>` is the qualified form only when that
// marketplace provides <name> somewhere, so a scoped package name such as `@scope/pkg` stays a plain name.
function checkPlugin(ws: Workspace, item: string): Result | null {
  const all = Object.values(ws.inventory).flatMap((inv) => inv.plugins);
  const at = item.lastIndexOf("@");
  const qualified = at > 0 && all.some((p) => p.name === item.slice(0, at) && p.marketplace === item.slice(at + 1));
  const name = qualified ? item.slice(0, at) : item;
  const own = installs(ws);
  if (!own.some((h) => h.p.name === name)) {
    const alias = all.filter((p) => p.name === name).map(nativeSourceOf).find((a) => a !== null);
    return alias ? refused("unknown_item", {
      effectNote: "None. This plugin is a native source install.",
      unchanged: `${POLICY_FILE} and harness files. plugin:${item} is the native install of source:${alias}, which ${NAME} turns on and off through that source`,
      needs: `Name the source instead: source:${alias}`,
      next: `Use source:${alias} and retry`,
    }) : null;
  }
  if (qualified && !ambiguous(own, name)) {
    return refused("unknown_item", {
      effectNote: "None. The plugin name needs no marketplace.",
      unchanged: `${POLICY_FILE} and harness files. Every device has plugin:${name} from one marketplace per agent, so it takes the plain form`,
      needs: `Use plugin:${name}`,
      next: `Use plugin:${name} and retry`,
    });
  }
  if (qualified || !ambiguous(own, name)) return null;
  const forms = qualifiedForms(own, name);
  return refused("ambiguous_plugin", {
    effectNote: "None. The plugin name is ambiguous.",
    unchanged: `${POLICY_FILE} and harness files. More than one marketplace provides plugin:${name} to one agent on one device: ${listText(forms)}`,
    needs: "Name the plugin with its marketplace",
    next: `Use one of ${forms.join(", ")} and retry`,
  });
}

export function checkItem(ws: Workspace, item: string): Result | null {
  const parsed = parseItemId(item);
  if (parsed?.kind === "plugin") {
    const bad = checkPlugin(ws, parsed.name);
    if (bad) return bad;
  }
  const known = knownItems(ws);
  if (parsed && known.includes(item)) return null;
  const bare = known.map((k) => k.replace(/^[a-z]+:/, ""));
  const bareHit = closest(item.replace(/^[a-z]+:/, ""), bare);
  const hit = closest(item, known) ?? (bareHit ? known[bare.indexOf(bareHit)]! : null);
  const where = `the item definitions in ${POLICY_FILE}`;
  return unknown("item", item, hit, parsed?.kind === "mcp" ? `${where}, or run ${NAME} mcp set ${parsed.name} to define the server` : where);
}

export function knownAgents(ws: Workspace): string[] {
  return [...new Set([...ws.agents, ...Object.keys(ws.policy.agents)])];
}

export function checkAgents(ws: Workspace, agents: string[]): Result | null {
  const known = knownAgents(ws);
  for (const a of agents) {
    if (known.includes(a)) continue;
    const hit = closest(a, known);
    return unknown("agent", a, hit ? agentLabel(hit) : null);
  }
  return null;
}

export interface RepoRef {
  identity: string;
}

export interface RepoOpts {
  lenient?: boolean;
}

const URL_FORM = /^[a-z][a-z0-9+.-]*:\/\/|^[^@\s/\\]+@[^:\s/\\]+:/i;

export function pathInput(ws: Pick<Workspace, "cwd" | "platform">, input: string): string | null {
  const win = ws.platform === "win32";
  const home = /^~(?=$|[\\/])/;
  const looks = home.test(input) || /^\.{1,2}(?=$|[\\/])/.test(input) || (win ? /^([A-Za-z]:)?[\\/]/ : /^\//).test(input);
  if (!looks) return null;
  return (win ? win32 : posix).resolve(ws.cwd, input.replace(home, homedir()));
}

const repoRefused = (code: string, input: string, why: string, needsText: string, next: string) =>
  refused(code, {
    effectNote: `The request has an unresolved repo. No target was resolved.`,
    unchanged: `${POLICY_FILE} and harness files. ${input}: ${why}`, needs: needsText, next,
  });

const ambiguousRepo = (input: string, ids: string[]) =>
  repoRefused("ambiguous_repo", input, `more than one repo is named ${input}: ${listText(ids)}`, "Name the repo by its URL or a path to its checkout", `Use one of ${ids.map((i) => `https://${i}`).join(", ")} and retry`);

// A --repo value: user, a [groups] name, a wildcard, a path to a checkout, a known name or identity, or a remote URL.
export async function resolveRepo(ws: Pick<Workspace, "policy" | "repos" | "cwd" | "platform">, input: string, opts: RepoOpts = {}): Promise<RepoRef | Result> {
  if (input === USER_SCOPE || input.includes("*") || ws.policy.groups[input]) return { identity: input };
  const path = pathInput(ws, input);
  if (path) {
    const co = await checkoutAt(path).catch(() => null);
    if (!co?.worktrees.length) return repoRefused("unknown_repo", input, `${path} is not inside a git checkout`, "Give a path inside a git checkout", "Fix the path and retry");
    if (!co.identity) return repoRefused("unknown_repo", input, `the checkout at ${co.path} has no origin remote, which ${NAME} uses to identify a repo`, "Add an origin remote to the checkout", "Run git remote add origin <url>, then retry");
    return { identity: ws.repos.find((r) => r.identity.toLowerCase() === co.identity!.toLowerCase())?.identity ?? co.identity };
  }
  const byName = ws.repos.filter((r) => r.names.includes(input));
  if (byName.length > 1) return ambiguousRepo(input, byName.map((r) => r.identity));
  if (byName.length) return { identity: byName[0]!.identity };
  const id = normalizeRemote(input);
  const byId = ws.repos.find((r) => r.identity.toLowerCase() === id.toLowerCase());
  if (byId) return { identity: byId.identity };
  if (URL_FORM.test(input) || (opts.lenient && input.includes("/"))) {
    if (id.split("/").filter(Boolean).length < 2) return repoRefused("unknown_repo", input, "the URL names no repo path", "Give the repo's full URL", "Fix the URL and retry");
    return { identity: id };
  }
  const pool = input.includes("/") ? ws.repos.map((r) => r.identity) : ws.repos.flatMap((r) => [...r.names, r.identity]);
  return unknown("repo", input, closest(input, pool));
}

export interface Scope {
  id: string;
  repo: string | null;
}

// The scopes a target names, with every known repo standing in for "every repo".
export function scopesFor(ws: Workspace, targets: Target[]): Scope[] {
  const out = new Map<string, Scope>();
  const add = (s: Scope) => out.set(s.id, s);
  const user = () => add({ id: "user", repo: null });
  const token = (pat: string) => {
    if (pat === USER_SCOPE) user();
    else if (ws.policy.groups[pat]) ws.policy.groups[pat]!.forEach(token);
    else if (pat.includes("*")) {
      const hits = ws.repos.filter((r) => repoMatches(pat, r.identity));
      if (hits.length) hits.forEach((r) => add({ id: `repo:${r.identity}`, repo: r.identity }));
      else add({ id: `repo:${pat}`, repo: pat });
    } else {
      const id = normalizeRemote(pat);
      add({ id: `repo:${id}`, repo: id });
    }
  };
  for (const t of targets) {
    if (t.repos !== null) {
      t.repos.forEach(token);
      continue;
    }
    user();
    ws.repos.forEach((r) => add({ id: `repo:${r.identity}`, repo: r.identity }));
  }
  return [...out.values()];
}

export const EVERYWHERE: Target = { agents: null, repos: null };

export const isWide = (t: Target) => t.repos === null || t.repos.length > 1 || t.repos.some((r) => r.includes("*"));

export const explainAt = (p: Policy, item: string, agent: string, s: Scope) => explain(p, item, agent, s.repo);

export { expandItems };

export function quoteArg(a: string): string {
  return /^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, "\\$1")}"`;
}

export const commandLine = (argv: string[]) => [NAME, ...argv.map(quoteArg)].join(" ");

// A bare -- ends the flags and what follows is a server command, so a flag added or dropped sits before it.
const flagEnd = (argv: string[]) => (argv.includes("--") ? argv.indexOf("--") : argv.length);

export const withFlag = (argv: string[], flag: string) => {
  const end = flagEnd(argv);
  return argv.slice(0, end).includes(flag) ? argv : [...argv.slice(0, end), flag, ...argv.slice(end)];
};

export const withoutFlag = (argv: string[], flag: string) => {
  const end = flagEnd(argv);
  return [...argv.slice(0, end).filter((a) => a !== flag), ...argv.slice(end)];
};
