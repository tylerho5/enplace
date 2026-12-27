import { existsSync } from "node:fs";
import { chmod, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { claudeCurrent, readClaudeMcp, runClaudeMcp } from "../agents/claude.js";
import { CodexRegionError, codexMcpCodec, codexMcpTables, codexTrusted, outsideRegion, readCodexMcp, removeCodexTables, setCodexMcpEnabled } from "../agents/codex.js";
import type { Hashes, McpFileCodec, NativeServer, Servers } from "../agents/mcpserver.js";
import { mapStrings, safeMessage, serverHash } from "../agents/mcpserver.js";
import { captureOAuth, renderOAuth } from "../agents/oauth.js";
import { jsonMcpCodec, readMcpJson } from "../agents/pi.js";
import { toDef } from "../capture.js";
import { activeAgents, envDir, loadRegistry, projectTrusted, type Env } from "../agents/registry.js";
import { expandHome, type Checkout, type Device } from "../device.js";
import { runCommand, type Runner } from "../exec.js";
import { EditConflictError, editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { setPath } from "../jsonedit.js";
import { NAME } from "../name.js";
import { agentLabel, UNDISCOVERED_SCOPE, type Change, type NeedsYou, type Unchanged } from "../output.js";
import { blobText } from "../gitindex.js";
import { OverlayBusyError, OverlayHandEditedError, overlayGate, overlayWriter, parkedReason } from "../overlay.js";
import { effective, explain, namedElsewhere, repoChoice, UNDISCOVERED } from "../policy/resolve.js";
import type { McpDef, Policy } from "../policy/types.js";
import { getSecret, secretsInBothStores, SecretLocked, UNLOCK_ADVICE, type DoubleStored } from "../secrets.js";
import { saveState, type State } from "../state.js";
import {
  claudeConfigFile, hiddenAt, hiddenLocations, MCP_FORMATS, mcpLocation, ownedAt, ownedLocations, pendingAddAt, removedAt,
  setHidden, setOwned, setPendingAdd, setRemoved, stampKey as stampOf, type FileKind, type McpFormat,
} from "../surfaces.js";
import { trackedPaths } from "../worktrees.js";
import { deviceExternal } from "../inventory.js";
import { shippedServers } from "../ships.js";
import { applyConnectors, planConnectors, type ConnectorsAction } from "./connectors.js";
import { inside, worktreeLookup, excludeAction, writeExclude, type ExcludeAction, type RenderScope } from "./links.js";
import type { RenderOutcome } from "./outcome.js";
import type { Overlaid } from "./overrides.js";

export { normalizeServer, serverHash, type NativeServer } from "../agents/mcpserver.js";
export type { ConnectorsAction } from "./connectors.js";

const CODECS: Record<FileKind, McpFileCodec> = { json: jsonMcpCodec, codex: codexMcpCodec };

// desired holds resolved secret values: never serialize or log an action.
export interface McpFileAction {
  kind: FileKind;
  file: string;
  scope: string;
  desired: Servers;
  // servers defined at user scope and hidden by their entry in this checkout
  hide?: string[];
  // native entries left exactly as they are this run (a credential could not be read, or the clone is dirty)
  hold?: string[];
  // the agent this file is rendered for, when more than one shares the format
  agent?: string;
  // servers the agent manages itself: enplace drops its ownership and leaves the entries in place
  release?: string[];
  // entries enplace did not write that the policy turns off for every agent reading this file
  strip?: string[];
  // set when the repo tracks the file and enplace edits it under skip-worktree
  overlay?: Overlaid;
  // servers the repo's version of the file defines, turned off in place here
  repoOff?: string[];
  // servers the repo's version defines that the policy's definition replaces here
  repoOver?: string[];
}

// The repo-defined servers enplace turned off in place in an overlaid file, by location.
const OFF = "mcpoff:";
const readOff = (state: State, loc: string): string[] => {
  try {
    return JSON.parse(state.keys[`${OFF}${loc}`] ?? "[]") as string[];
  } catch {
    return [];
  }
};
const offLocations = (state: State) => Object.keys(state.keys).filter((k) => k.startsWith(OFF)).map((k) => k.slice(OFF.length));

// The repo's own servers in an overlaid file: off in place, back to the repo's value, or the repo's definition put back
// once the policy's replacement is gone.
function repoEdits(a: McpFileAction, base: string, text: string, ownedOff: string[]): string {
  const codex = a.kind === "codex";
  const defs = (t: string) => (codex ? readCodexMcp(t) : readMcpJson(t)) as Record<string, Record<string, unknown> | undefined>;
  const repo = defs(base);
  let next = text;
  const off = (n: string, v: unknown) => {
    if (!defs(next)[n]) return;
    if (codex) next = setCodexMcpEnabled(next, n, typeof v === "boolean" ? v : null);
    else next = setPath(next, ["mcpServers", n, "disabled"], v === undefined ? undefined : v);
  };
  const repoNames = codex ? outsideRegion(base) : Object.keys(repo);
  for (const n of repoNames.filter((x) => !defs(next)[x] && !(x in a.desired) && !(a.repoOver ?? []).includes(x))) {
    if (!codex) next = setPath(next, ["mcpServers", n], repo[n]);
    else {
      const eol = next.includes("\r\n") ? "\r\n" : "\n";
      next = `${next}${next === "" || next.endsWith("\n") ? "" : eol}${next === "" ? "" : eol}${codexMcpTables(base, n)}`;
    }
  }
  for (const n of ownedOff.filter((x) => !(a.repoOff ?? []).includes(x))) off(n, codex ? repo[n]?.enabled : repo[n]?.disabled);
  for (const n of a.repoOff ?? []) off(n, codex ? false : true);
  return next;
}

export interface ClaudeMcpAction {
  kind: "claude";
  claudeScope: "user" | "local";
  cwd: string | null;
  config: string;
  scope: string;
  desired: Servers;
  hold?: string[];
  // client secrets by server, passed to `claude mcp add-json --client-secret`; Claude keeps them out of its config
  clientSecrets?: Record<string, string>;
  release?: string[];
  strip?: string[];
}

export type McpAction = McpFileAction | ClaudeMcpAction | ConnectorsAction | ExcludeAction;

export interface McpPlan {
  actions: McpAction[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
  // owned locations forgotten this run: their checkout or configuration is gone
  drop: string[];
}

export interface McpResult {
  changed: Change[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
  outcomes: RenderOutcome[];
}

// hold: native changes were not captured this run, so an owned server that is now absent stays absent and owned.
export interface McpPlanOptions {
  env?: Env;
  getSecret?: (name: string) => Promise<string | null>;
  inBothStores?: (names: string[]) => Promise<DoubleStored[]>;
  hold?: boolean;
}

export interface McpApplyOptions {
  run?: Runner;
  beforeReplace?: (path: string) => void | Promise<void>;
  hold?: boolean;
}

export interface Reconcile {
  set: string[];
  remove: string[];
  hand: string[];
  collide: string[];
  stuck: string[];
  held: string[];
  own: Hashes;
}

export function reconcile(
  current: Hashes, desired: Servers, owned: Hashes, fixed: string[] = [], hold = false, keep: string[] = [], retry: string[] = [],
): Reconcile {
  const r: Reconcile = { set: [], remove: [], hand: [], collide: [], stuck: [], held: [], own: {} };
  const kept = new Set(keep);
  for (const n of [...new Set([...Object.keys(desired), ...Object.keys(owned)])].sort()) {
    const c = current[n];
    const h = owned[n];
    // A kept entry is never rewritten: a missing credential must not strip a working native definition.
    if (kept.has(n)) {
      if (h !== undefined) r.own[n] = h;
      continue;
    }
    if (desired[n]) {
      const d = serverHash(desired[n]);
      if (c === d) {
        if (h !== undefined) r.own[n] = d;
      } else if (c !== undefined && fixed.includes(n)) {
        r.collide.push(n);
        if (h !== undefined) r.own[n] = h;
      } else if (c === undefined && h !== undefined && hold && !retry.includes(n)) {
        r.held.push(n);
        r.own[n] = h;
      } else if (c === undefined || c === h) {
        r.set.push(n);
        r.own[n] = d;
      } else if (h === undefined) r.collide.push(n);
      else {
        r.hand.push(n);
        r.own[n] = h;
      }
    } else if (c !== undefined && fixed.includes(n)) {
      r.stuck.push(n);
      r.own[n] = h!;
    } else if (c !== undefined && c === h) r.remove.push(n);
    else if (c !== undefined) {
      r.hand.push(n);
      r.own[n] = h!;
    }
  }
  return r;
}

type Located = McpFileAction | ClaudeMcpAction;
const locOf = (a: Located) => mcpLocation(a.kind, a.kind === "claude" ? a.cwd : a.file);
const stampKey = (a: Located) => stampOf(locOf(a));
// Codex and Pi read an OAuth client secret only from their own config file, so a file holding one is owner-only.
async function keepPrivate(file: string, text: string | null): Promise<void> {
  if (process.platform === "win32" || !text || !/client_?secret/i.test(text)) return;
  const mode = (await stat(file).catch(() => null))?.mode;
  if (mode !== undefined && mode & 0o077) await chmod(file, mode & 0o700).catch(() => undefined);
}

const where = (a: Located) => (a.kind === "claude" ? `Claude ${a.claudeScope} scope${a.cwd ? ` in ${a.cwd}` : ""}` : a.file);

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function nativeDef(def: McpDef, fmt: McpFormat, agent: string, secrets: Record<string, string>): NativeServer {
  const home = (s: string) => s.split("{home}").join(homedir());
  const out: NativeServer = {};
  if (fmt.kind === "claude") out.type = def.url ? "http" : "stdio";
  if (def.command) out.command = home(def.command);
  if (def.args?.length) out.args = def.args.map(home);
  if (def.url) out.url = def.url;
  const env = Object.fromEntries((def.env ?? []).filter((n) => n in secrets).map((n) => [n, secrets[n]!]));
  if (Object.keys(env).length) out.env = env;
  const secret = def.oauth?.client_secret;
  if (def.oauth && def.url) Object.assign(out, renderOAuth(fmt.oauth, def.oauth, secret === undefined ? undefined : secrets[secret]));
  const extra = def.native?.[agent];
  if (extra) Object.assign(out, mapStrings(extra, home));
  return out;
}

// The credentials a native entry holds, or null when it lacks one its format would show.
function secretsIn(def: McpDef, fmt: McpFormat, entry: NativeServer): Record<string, string> | null {
  const out: Record<string, string> = {};
  const env = (entry.env ?? {}) as Record<string, unknown>;
  for (const n of def.env ?? []) {
    const v = env[n];
    if (typeof v !== "string") return null;
    out[n] = v;
  }
  const name = def.oauth?.client_secret;
  if (name !== undefined && fmt.oauth?.fields.client_secret.length) {
    const c = captureOAuth(fmt.oauth, entry);
    if (!("secret" in c) || c.secret === undefined) return null;
    out[name] = c.secret;
  }
  return out;
}

// Ownership minus the servers the agent manages itself, so reconcile neither rewrites nor removes them.
function ownedFor(a: Located, state: State): Hashes {
  const owned = ownedAt(state, locOf(a));
  for (const n of a.release ?? []) delete owned[n];
  return owned;
}

// move: released entries still inside the block enplace writes, which a write must carry out of it.
// Strip entries still in the config: present, not wanted here, and not owned.
const stripOf = (a: Located, current: Hashes, own: Hashes) =>
  (a.strip ?? []).filter((n) => current[n] !== undefined && !(n in a.desired) && own[n] === undefined);

// An unedited owned entry outside the region that the policy no longer gives goes the same way as a strip entry.
function withStrip(a: Located, current: Hashes, r: Reconcile): { r: Reconcile; strip: string[] } {
  const gone = r.stuck.filter((n) => current[n] === r.own[n]);
  const own = { ...r.own };
  for (const n of gone) delete own[n];
  return { r: { ...r, stuck: r.stuck.filter((n) => !gone.includes(n)), own }, strip: [...stripOf(a, current, r.own), ...gone] };
}

export async function previewMcp(a: Located, state: State, hold: boolean): Promise<Reconcile & { move: string[] }> {
  const owned = ownedFor(a, state);
  if (a.kind === "claude") {
    const current = await claudeCurrent(a.config, a.cwd, owned);
    const r = reconcile(current, a.desired, owned, [], hold, a.hold, pendingAddAt(state, locOf(a)));
    return { ...r, remove: [...r.remove, ...stripOf(a, current, r.own)], move: [] };
  }
  const v = CODECS[a.kind].view(await readOrNull(a.file), owned, state.hashes[stampKey(a)], hiddenAt(state, locOf(a)));
  const { r, strip } = withStrip(a, v.current, reconcile(v.current, a.desired, v.owned, v.fixed, hold, a.hold));
  return { ...r, remove: [...r.remove, ...strip], move: (a.release ?? []).filter((n) => v.region?.includes(n)) };
}

// The native definitions at one destination, as the agent wrote them.
async function nativeAt(a: Located): Promise<Servers> {
  if (a.kind === "claude") return readClaudeMcp(await readFile(a.config, "utf8"), a.cwd) ?? {};
  const text = await readOrNull(a.file);
  return a.kind === "codex" ? readCodexMcp(text ?? "") : readMcpJson(text);
}

// Native state of one destination, for decisions the plan makes before it writes anything.
async function currentAt(a: Located, state: State): Promise<Hashes> {
  const owned = ownedFor(a, state);
  if (a.kind === "claude") return claudeCurrent(a.config, a.cwd, owned);
  return CODECS[a.kind].view(await readOrNull(a.file), owned, state.hashes[stampKey(a)], hiddenAt(state, locOf(a))).current;
}

export async function planMcp(
  policy: Policy, device: Device, { scope, checkouts }: RenderScope, state: State, opts: McpPlanOptions = {},
): Promise<McpPlan> {
  const env = opts.env ?? process.env;
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const plan: McpPlan = { actions: [], needsYou: [], unchanged: [], drop: [] };
  const said = new Set<string>();
  const need = (key: string, n: NeedsYou) => {
    if (!said.has(key)) plan.needsYou.push(n), said.add(key);
  };

  const secretCache = new Map<string, string | SecretLocked | null>();
  const read = (n: string) => (opts.getSecret ?? getSecret)(n).catch((e) => {
    if (e instanceof SecretLocked) return e;
    throw e;
  });
  const missingCred = new Set<string>();
  const missingClientSecret = new Set<string>();
  const lockedCred = new Set<string>();
  const absentCred = new Set<string>();
  // Reported only for a server some destination needs the credential for.
  const lockedNeeds: { server: string; key: string; need: NeedsYou }[] = [];
  const needsUnlock = new Set<string>();
  const heldCode = (n: string) => lockedCred.has(n) && !absentCred.has(n) ? "credential_unreadable" : "credential_missing";
  const secretsFor = async (server: string, def: McpDef) => {
    const out: Record<string, string> = {};
    for (const n of [...(def.env ?? []), ...(def.oauth?.client_secret ? [def.oauth.client_secret] : [])]) {
      if (!secretCache.has(n)) secretCache.set(n, await read(n));
      const v = secretCache.get(n);
      if (typeof v === "string") {
        out[n] = v;
        continue;
      }
      missingCred.add(server);
      (v instanceof SecretLocked ? lockedCred : absentCred).add(server);
      if (n === def.oauth?.client_secret) missingClientSecret.add(server);
      const key = `secret\0${server}\0${n}`;
      if (v instanceof SecretLocked) {
        lockedNeeds.push({ server, key, need: {
          reason_code: "credential_unreadable",
          action: `mcp:${server} is configured. Its local credential ${n} is in ${v.store}, which this session cannot unlock (as over SSH), so agents that have an entry keep it. ${UNLOCK_ADVICE}`,
        } });
      } else {
        need(key, {
          reason_code: "credential_missing",
          action: `mcp:${server} is configured. Its local credential ${n} is missing; run ${NAME} secret set ${n} on this device, then sync again.`,
        });
      }
    }
    return out;
  };

  interface Target {
    action: Located;
    base: string | null;
    checkout: Checkout | null;
  }
  const targets = new Map<string, Target>();
  // What `desired` would hold for a server if each credential it cannot read matches the one in the given entry.
  const withEntrySecrets = new Map<string, (entry: NativeServer) => NativeServer | null>();
  const target = (t: Target) => {
    const key = locOf(t.action);
    if (!targets.has(key)) targets.set(key, t);
    return targets.get(key)!;
  };
  const claudeConfig = (a: string) => claudeConfigFile(registry[a]!, env);
  const claudeAction = (agent: string, cwd: string | null, scopeId: string): ClaudeMcpAction =>
    ({ kind: "claude", claudeScope: cwd ? "local" : "user", cwd, config: claudeConfig(agent), scope: scopeId, desired: {} });
  const scopeOf = (co: Checkout | null | undefined) => (co ? `repo:${co.identity ?? co.path}` : "user");
  // The agent's user-scope destination, or null where it has none.
  const userAction = (agent: string): Located | null => {
    const def = registry[agent]!;
    const fmt = MCP_FORMATS[def.mcp.format];
    if (!fmt) return null;
    if (fmt.kind === "claude") return claudeAction(agent, null, "user");
    return def.mcp.user ? { kind: fmt.kind, file: expandHome(def.mcp.user), scope: "user", desired: {}, agent } : null;
  };

  const place = async (agent: string, defined: string[], co: Checkout | null) => {
    const def = registry[agent]!;
    const fmt = MCP_FORMATS[def.mcp.format];
    if (!defined.length) return;
    if (!fmt) {
      need(`format\0${agent}`, { reason_code: "mcp_format_unsupported", agent, action: `${NAME} cannot write MCP format "${def.mcp.format}" for ${agent}; configure ${defined.join(", ")} by hand.` });
      return;
    }
    const spots: Target[] = [];
    if (fmt.kind === "claude") {
      spots.push({ action: claudeAction(agent, co?.path ?? null, scopeOf(co)), base: co?.path ?? null, checkout: co });
    } else if (!co) {
      const action = userAction(agent);
      if (action) spots.push({ action, base: null, checkout: null });
    } else if (def.mcp.project) {
      const bases = fmt.project === "checkout" ? [co.path] : co.worktrees;
      for (const b of bases) spots.push({ action: { kind: fmt.kind, file: join(b, def.mcp.project), scope: scopeOf(co), desired: {}, agent }, base: b, checkout: co });
    } else {
      // The agent lacks the file altogether, so this is a reach gap, not a cell a change command could fix.
      plan.unchanged.push({
        items: defined.map((n) => `mcp:${n}`), reason_code: "reach_gap", agent, scope: scopeOf(co),
        reason: `${agentLabel(agent)} has no per-repo server file, so it does not get ${defined.map((n) => `mcp:${n}`).join(", ")} in ${co.identity ?? co.path}, where their entries turn them on only per repo`,
      });
      return;
    }
    for (const s of spots) {
      const t = target(s);
      for (const n of defined) {
        const d = policy.mcp[n]!;
        const secrets = await secretsFor(n, d);
        t.action.desired[n] = nativeDef(d, fmt, agent, secrets);
        withEntrySecrets.set(`${locOf(t.action)}\0${n}`, (entry) => {
          const held = secretsIn(d, fmt, entry);
          return held && nativeDef(d, fmt, agent, { ...held, ...secrets });
        });
        const cs = d.oauth?.client_secret;
        if (t.action.kind === "claude" && d.url && cs !== undefined && secrets[cs] !== undefined) {
          t.action.clientSecrets = { ...t.action.clientSecrets, [n]: secrets[cs] };
        }
      }
    }
  };

  const ignored = (a: string) => policy.agents[a]?.mcp?.ignore ?? [];
  // A server only repos define is never written; its entry only turns the repo's definition on or off.
  const wanted = (a: string, repo: string | null) =>
    effective(policy, a, repo).mcp.filter((n) => !ignored(a).includes(n) && !policy.repoOnly?.includes(`mcp:${n}`));
  const userNames = Object.fromEntries(agents.map((a) => [a, wanted(a, null)])) as Record<string, string[]>;
  const repoNames = Object.fromEntries(checkouts.map((co) => [
    co.path, Object.fromEntries(agents.map((a) => [a, wanted(a, co.identity)])),
  ])) as Record<string, Record<string, string[]>>;

  // The servers a repo's tracked project file defines, by agent and repo.
  const shipped = new Map<string, Set<string>>();
  for (const a of agents) {
    for (const co of checkouts.filter((c) => c.identity)) {
      const key = `${a}\0${co.identity}`;
      shipped.set(key, new Set([...(shipped.get(key) ?? []), ...(await shippedServers(registry[a]!, co))]));
    }
  }
  // Where the policy picks the repo's own definition, enplace neither replaces nor turns off it, and writes none of its own.
  const subscribed = (a: string, repo: string | null, n: string) =>
    repo !== null && repoChoice(policy, `mcp:${n}`, a, repo, shipped.get(`${a}\0${repo}`)?.has(n) ?? false) === "subscribe";

  // A server visible at user scope but not in some checkout needs a per-checkout hide. An agent with a verified
  // lever keeps its user entry and hides it there. One without a lever keeps its user entry too: dropping it would
  // take the server from every checkout this device has not discovered, so the repo's exclusion is reported instead.
  for (const a of agents) {
    if (registry[a]!.mcpHide) continue;
    const user = new Set(userNames[a]);
    const hidden = new Set<string>();
    const repos = new Set<string>();
    for (const co of checkouts) {
      for (const n of user) {
        if (repoNames[co.path]![a]!.includes(n) || subscribed(a, co.identity, n)) continue;
        hidden.add(n);
        repos.add(co.identity ?? co.path);
      }
    }
    if (!hidden.size) continue;
    need(`no-hide\0${a}`, {
      reason_code: "cannot_enforce", agent: a,
      action: `${agentLabel(a)} has no per-repo off switch, so ${NAME} keeps ${[...hidden].sort().map((n) => `mcp:${n}`).join(", ")} in its user config and cannot turn it off in ${[...repos].sort().join(", ")}, which its entry excludes. Give that repo back in the entry, or turn the server off in that repo by hand.`,
    });
  }

  // An agent with a per-repo off switch writes it only in discovered checkouts, so a repo this device never scanned
  // keeps the user entry; like links.ts, that is a standing reach gap, not a task.
  if (scope === "all") {
    for (const a of agents.filter((x) => registry[x]!.mcpHide)) {
      const off = userNames[a]!.filter((n) => !wanted(a, UNDISCOVERED).includes(n)).map((n) => `mcp:${n}`);
      if (!off.length) continue;
      plan.unchanged.push({
        items: off, reason_code: "reach_gap", agent: a, scope: UNDISCOVERED_SCOPE,
        reason: `${agentLabel(a)} still loads ${off.join(", ")} in a repo outside search_roots that their entries exclude, because ${NAME} turns them off only in the repos it discovers`,
      });
    }
    for (const a of agents) {
      for (const { repo, items } of namedElsewhere(policy, checkouts.map((co) => co.identity), (r) => wanted(a, r), userNames[a]!)) {
        const ids = items.map((n) => `mcp:${n}`);
        plan.unchanged.push({
          items: ids, reason_code: "reach_gap", agent: a, scope: `repo:${repo}`,
          reason: `${agentLabel(a)} does not follow the entries of ${ids.join(", ")} in ${repo}, because this device has no checkout of it under search_roots and ${NAME} writes per-repo server settings only in the checkouts it finds. If it is cloned here, add its folder to search_roots`,
        });
      }
    }
  }

  // --here writes no user-scope config, so a server placed there that the entry now turns off at user scope stays,
  // and no per-repo off switch is written for it: like links.ts, a reach gap until a full sync.
  if (scope !== "all") {
    for (const a of agents) {
      const at = userAction(a);
      if (!at) continue;
      const placedAtUser = Object.keys(ownedAt(state, locOf(at))).filter((n) => !ignored(a).includes(n) && !userNames[a]!.includes(n));
      for (const co of checkouts) {
        const kept = placedAtUser.filter((n) => !repoNames[co.path]![a]!.includes(n) && !subscribed(a, co.identity, n)).sort().map((n) => `mcp:${n}`);
        if (!kept.length) continue;
        plan.unchanged.push({
          items: kept, reason_code: "reach_gap", agent: a, scope: scopeOf(co),
          reason: `${agentLabel(a)} keeps ${kept.join(", ")} in ${co.identity ?? co.path}, which their entries exclude, until a full ${NAME} sync: a --here sync does not change user-scope server config`,
        });
      }
    }
  }

  if (scope === "all") for (const a of agents) await place(a, userNames[a]!, null);
  for (const co of checkouts) {
    for (const a of agents) {
      const user = new Set(userNames[a]);
      await place(a, repoNames[co.path]![a]!.filter((n) => (!user.has(n) || shipped.get(`${a}\0${co.identity}`)?.has(n)) && !subscribed(a, co.identity, n)), co);
    }
  }

  // Verified per-checkout hides: write the lever in the checkout instead of dropping the user entry.
  const hideFor = (agent: string): { co: Checkout; base: string; file: string; names: string[] }[] => {
    const lever = registry[agent]?.mcpHide;
    const project = registry[agent]?.mcp.project;
    if (!lever || !project) return [];
    const out: { co: Checkout; base: string; file: string; names: string[] }[] = [];
    for (const co of checkouts) {
      const user = userNames[agent]!;
      const names = user.filter((n) => policy.mcp[n] && !repoNames[co.path]![agent]!.includes(n) && !subscribed(agent, co.identity, n)).sort();
      if (!names.length) continue;
      const bases = lever.kind === "codex-mcp-enabled" ? [co.path] : co.worktrees;
      for (const b of bases) out.push({ co, base: b, file: join(b, project), names });
    }
    return out;
  };

  // A project file that defines a server whose entry turns it off here, for an agent that reads that file.
  for (const a of agents) {
    const project = registry[a]?.mcp.project;
    const fmt = MCP_FORMATS[registry[a]!.mcp.format];
    if (!registry[a]?.mcpHide || !project || !fmt || fmt.kind === "claude") continue;
    for (const co of checkouts) {
      const on = new Set(effective(policy, a, co.identity).mcp);
      for (const b of fmt.project === "checkout" ? [co.path] : co.worktrees) {
        const file = join(b, project);
        const text = await readOrNull(file).catch(() => null);
        if (text === null) continue;
        const defined = (() => {
          try {
            return fmt.kind === "codex" ? outsideRegion(text) : Object.keys(readMcpJson(text));
          } catch {
            return [];
          }
        })();
        if (defined.some((n) => policy.reach[`mcp:${n}`] && !on.has(n) && !ignored(a).includes(n) && !subscribed(a, co.identity, n))) {
          target({ action: { kind: fmt.kind as FileKind, file, scope: scopeOf(co), desired: {}, agent: a }, base: b, checkout: co });
        }
      }
    }
  }

  const hideByAgent = new Map(agents.map((a) => [a, hideFor(a)]));
  for (const [agent, hides] of hideByAgent) {
    for (const h of hides) {
      const t = target({ action: { kind: MCP_FORMATS[registry[agent]!.mcp.format]!.kind as FileKind, file: h.file, scope: `repo:${h.co.identity ?? h.co.path}`, desired: {}, hide: [], agent }, base: h.base, checkout: h.co });
      if (t.action.kind !== "claude") t.action.hide = [...new Set([...(t.action.hide ?? []), ...h.names])].sort();
    }
  }
  const wantedHideFiles = new Set([...hideByAgent.values()].flat().map((h) => h.file));

  // A lever file enplace only ever hid entries in still needs a pass to clear them once the entry stops hiding them.
  const ownedLocs = ownedLocations(state);
  const userFiles = new Set(agents.flatMap((x) => (registry[x]!.mcp.user ? [expandHome(registry[x]!.mcp.user!)] : [])));
  for (const loc of [...new Set([...ownedLocs, ...hiddenLocations(state), ...offLocations(state)])]) {
    if (targets.has(loc)) continue;
    const [kind, ...rest] = loc.split(":");
    const path = rest.join(":");
    if (kind !== "claude" && !ownedLocs.includes(loc) && !wantedHideFiles.has(path) && !existsSync(path)) {
      // a lever file we only held "off" entries in is gone; forget the location instead of recreating it
      setHidden(state, loc, []);
      continue;
    }
    // A deleted checkout leaves a Claude local entry in ~/.claude.json that no longer applies; running
    // `claude mcp` there fails with ENOENT and looks like a missing command. Forget the location instead.
    if (kind === "claude" && path !== "user" && !existsSync(path.slice("local:".length))) {
      plan.drop.push(loc);
      setOwned(state, loc, {});
      setHidden(state, loc, []);
      setPendingAdd(state, loc, []);
      setRemoved(state, loc, []);
      plan.unchanged.push({
        items: [], reason_code: "checkout_gone",
        reason: `${path.slice("local:".length)} no longer exists, so ${NAME} stopped owning its Claude local entries`,
      });
      continue;
    }
    // Claude locations are "user" or "local:<checkout>", not paths: inside() would resolve them against the process cwd.
    const co = kind === "claude"
      ? checkouts.find((c) => path === `local:${c.path}`)
      : checkouts.find((c) => c.worktrees.some((w) => w === path || inside(w, path)));
    const userLoc = kind === "claude" ? path === "user" : userFiles.has(path);
    // A project file whose checkout is gone leaves nothing to keep: forget the location, as for Claude above.
    if (!co && !userLoc && kind !== "claude" && !existsSync(dirname(path))) {
      setOwned(state, loc, {});
      setHidden(state, loc, []);
      setPendingAdd(state, loc, []);
      setRemoved(state, loc, []);
      continue;
    }
    // A checkout that still exists but was not discovered this run (moved remote, outside the search roots) keeps its entries.
    if (!co && (scope !== "all" || !userLoc)) continue;
    const base = co ? (kind === "claude" ? co.path : worktreeLookup(co.worktrees)(path) ?? co.path) : null;
    if (kind === "claude") {
      const cwd = path === "user" ? null : path.slice("local:".length);
      target({ action: claudeAction("claude", cwd, cwd ? `repo:${co?.identity ?? cwd}` : "user"), base, checkout: co ?? null });
    } else {
      target({ action: { kind: kind as FileKind, file: path, scope: scopeOf(co), desired: {} }, base, checkout: co ?? null });
    }
  }

  const readersOf = (a: Located, base: string | null) => agents.filter((x) => {
    const m = registry[x]!.mcp;
    if (MCP_FORMATS[m.format]?.kind !== a.kind) return false;
    if (a.kind === "claude") return claudeConfig(x) === a.config;
    return (!!m.user && expandHome(m.user) === a.file) || (base !== null && !!m.project && join(base, m.project) === a.file);
  });

  // An entry enplace did not write goes when the policy turns its server off for every agent reading that config.
  const offHere = (agent: string, repo: string | null, n: string) => {
    if (ignored(agent).includes(n)) return false;
    const e = explain(policy, `mcp:${n}`, agent, repo);
    return !e.visible && e.entry !== null;
  };
  const stripSpots: Target[] = [];
  for (const a of agents) {
    const m = registry[a]!.mcp;
    const fmt = MCP_FORMATS[m.format];
    if (!fmt) continue;
    if (fmt.kind === "claude") {
      if (scope === "all") stripSpots.push({ action: claudeAction(a, null, "user"), base: null, checkout: null });
      for (const co of checkouts) stripSpots.push({ action: claudeAction(a, co.path, scopeOf(co)), base: co.path, checkout: co });
      continue;
    }
    if (scope === "all" && m.user) stripSpots.push({ action: { kind: fmt.kind, file: expandHome(m.user), scope: "user", desired: {}, agent: a }, base: null, checkout: null });
    if (!m.project) continue;
    for (const co of checkouts) {
      for (const b of fmt.project === "checkout" ? [co.path] : co.worktrees) {
        stripSpots.push({ action: { kind: fmt.kind, file: join(b, m.project), scope: scopeOf(co), desired: {}, agent: a }, base: b, checkout: co });
      }
    }
  }
  // Capture moves a native entry's inline secrets to the credential store first, so strip only after it ran.
  const scanned = new Set<string>();
  for (const s of opts.hold ? [] : stripSpots) {
    const loc = locOf(s.action);
    if (scanned.has(loc)) continue;
    scanned.add(loc);
    const a = s.action;
    let stubs: string[] = [];
    if (a.kind !== "claude") {
      if (!existsSync(a.file)) continue;
      if (s.base && s.checkout && (await trackedPaths(s.base, [a.file]))?.size !== 0) continue;
      stubs = await readOrNull(a.file).then((t) => CODECS[a.kind].hidden(t)).catch(() => []);
    }
    const present = await currentAt(a, state).catch(() => ({} as Hashes));
    const owned = ownedAt(state, loc);
    const desired = targets.get(loc)?.action.desired ?? {};
    const readers = readersOf(a, s.base);
    const repo = s.checkout ? s.checkout.identity : null;
    const strip = Object.keys(present)
      .filter((n) => owned[n] === undefined && !(n in desired) && !stubs.includes(n) && readers.length > 0 && readers.every((x) => offHere(x, repo, n)))
      .sort();
    // An entry holding a credential stays: capture moves secrets only for entries it can take, so removing it could lose one.
    const raw = strip.length ? await nativeAt(a).catch(() => ({} as Servers)) : {};
    const held = strip.filter((n) => {
      const m = raw[n] ? toDef(raw[n]!, homedir(), { format: MCP_FORMATS[registry[readers[0]!]!.mcp.format], agent: readers[0], server: n }) : null;
      return !m || !("def" in m) || m.secrets.length > 0;
    });
    if (held.length) {
      need(`strip-held\0${loc}`, {
        reason_code: "cannot_enforce", scope: a.scope,
        action: `${where(a)} defines ${held.map((n) => `mcp:${n}`).join(", ")} with a credential in the entry, and the policy turns ${held.length === 1 ? "it" : "them"} off here. ${NAME} left ${held.length === 1 ? "it" : "them"} in place so the credential is not lost; delete the entry by hand.`,
      });
    }
    const go = strip.filter((n) => !held.includes(n));
    if (go.length) target(s).action.strip = go;
  }

  // A destination releases the servers every agent that writes it ignores.
  for (const t of targets.values()) {
    const a = t.action;
    const at = readersOf(a, t.base);
    const release = at.length ? ignored(at[0]!).filter((n) => at.every((x) => ignored(x).includes(n))) : [];
    if (release.length) a.release = release;
  }

  const excludes = new Map<string, { co: Checkout; paths: string[] }>();
  for (const t of [...targets.values()].sort((x, y) => locOf(x.action).localeCompare(locOf(y.action)))) {
    const a = t.action;
    const loc = locOf(a);
    const gone = removedAt(state, loc).filter((n) => n in a.desired);
    for (const n of gone) delete a.desired[n];
    if (gone.length) {
      plan.unchanged.push({
        items: gone.map((n) => `mcp:${n}`), reason_code: "removed_locally",
        reason: `${where(a)} leaves out ${gone.join(", ")}; it was removed there on this device`,
      });
    }
    let unmet: string[] = [];
    // A credential that cannot be read must not strip a working reachable entry: keep what the agent has and say so.
    if (missingCred.size) {
      const ownedNow = ownedAt(state, loc);
      const present = await currentAt(a, state).catch(() => ({} as Hashes));
      const kept = Object.keys(a.desired).filter((n) => missingCred.has(n) && ownedNow[n] !== undefined && present[n] !== undefined);
      const locked = Object.keys(a.desired).filter((n) => heldCode(n) === "credential_unreadable");
      const native = locked.length ? await nativeAt(a).catch(() => ({} as Servers)) : {};
      const current = new Set(locked.filter((n) => {
        const want = kept.includes(n) && native[n] ? withEntrySecrets.get(`${loc}\0${n}`)?.(native[n]!) : null;
        return !!want && serverHash(want) === ownedNow[n] && present[n] === ownedNow[n];
      }));
      unmet = locked.filter((n) => !current.has(n));
      if (kept.length) {
        for (const n of kept) delete a.desired[n];
        a.hold = [...new Set([...(a.hold ?? []), ...kept])];
        for (const n of kept) {
          if (current.has(n)) {
            plan.unchanged.push({ items: [`mcp:${n}`], reason_code: "in_sync", reason: `${where(a)} already matches ${NAME}.toml` });
            continue;
          }
          plan.unchanged.push({
            items: [`mcp:${n}`], reason_code: heldCode(n),
            reason: `${where(a)} keeps the ${n} entry it has; its local credential could not be read, so the rest of the definition was not rewritten`,
          });
        }
      }
      // Claude takes a client secret only when it adds the server, and the entry never shows it, so an entry added
      // without it would never be rewritten once the credential is stored.
      if (a.kind === "claude") {
        for (const n of Object.keys(a.desired).filter((x) => missingClientSecret.has(x))) {
          delete a.desired[n];
          plan.unchanged.push({
            items: [`mcp:${n}`], reason_code: heldCode(n),
            reason: `${where(a)} leaves out ${n} until its client secret ${heldCode(n) === "credential_unreadable" ? "can be read" : "is stored"}; Claude takes the secret only when it adds the server`,
          });
        }
      }
    }
    const items = Object.keys(a.desired).map((n) => `mcp:${n}`);
    const wantHide = a.kind === "claude" ? [] : (a.hide ?? []);
    const hideOwned = hiddenAt(state, loc);
    const base: string | null = t.base;
    const leverAgent = a.kind !== "claude" && base !== null
      ? agents.find((x) => registry[x]!.mcpHide && join(base, registry[x]!.mcp.project ?? "") === a.file)
      : undefined;
    // A tracked project file is edited under skip-worktree, or left alone with the reason.
    let repoServers: string[] = [];
    if (a.kind !== "claude" && t.checkout && t.base) {
      const readers = readersOf(a, t.base);
      const config = expandHome(registry.codex?.mcp.user ?? `${envDir(env, "CODEX_HOME", "~/.codex")}/config.toml`);
      const trusted = a.kind === "codex"
        ? codexTrusted((await readOrNull(config).catch(() => null)) ?? "", t.checkout.path)
        : readers.every((x) => !registry[x]!.requiresProjectTrust || projectTrusted(registry[x]!, t.base!, env));
      const gate = await overlayGate(t.base, a.file, state, trusted);
      if (gate.kind === "refused") {
        need(`overlay\0${a.file}`, { ...gate.needsYou, agent: leverAgent, scope: a.scope });
        continue;
      }
      if (gate.kind === "parked") {
        plan.unchanged.push({ items, reason_code: "overlay_parked", reason: parkedReason(a.file, gate.why) });
        continue;
      }
      if (gate.kind === "skip") {
        if (items.length || wantHide.length) {
          need(`trust-tracked\0${a.file}`, {
            reason_code: a.kind === "codex" ? "codex_untrusted" : "pi_untrusted", agent: leverAgent ?? readers[0], scope: a.scope,
            action: `${a.kind === "codex" ? "Codex" : readers[0] ?? "The agent"} does not read ${a.file} until it trusts ${a.kind === "codex" ? t.checkout.path : t.base}, so ${NAME} left that tracked file alone. Trust the project there, then sync again.`,
          });
        }
        continue;
      }
      if (gate.kind === "overlay") {
        a.overlay = { worktree: gate.worktree, rel: gate.rel, base: gate.base };
        const base = (await blobText(gate.worktree, gate.base)) ?? "";
        repoServers = a.kind === "codex" ? outsideRegion(base) : Object.keys(readMcpJson(base));
        const ownedHere = ownedAt(state, loc);
        const over = Object.keys(a.desired).filter((n) => repoServers.includes(n) && ownedHere[n] === undefined);
        if (over.length) a.repoOver = over;
      }
    }
    for (const n of unmet) needsUnlock.add(n);
    if (a.kind !== "claude" && a.overlay) {
      // Under an overlay the repo's own definition is turned off in place, whoever wrote the file's current entry.
      const readers = readersOf(a, t.base);
      const offHere = (n: string) => !!policy.reach[`mcp:${n}`] &&
        readers.every((x) => !ignored(x).includes(n) && !effective(policy, x, t.checkout?.identity ?? null).mcp.includes(n) && !subscribed(x, t.checkout?.identity ?? null, n));
      const off = [...new Set([...wantHide.filter((n) => repoServers.includes(n)), ...repoServers.filter(offHere)])].sort();
      a.hide = wantHide.filter((n) => !off.includes(n));
      if (off.length) a.repoOff = off;
    } else if (a.kind !== "claude" && t.checkout && t.base && (wantHide.length || hideOwned.length)) {
      // A definition the checkout makes itself, and enplace does not own, wins over a user-scope entry: the
      // per-checkout off switch cannot hide it, so report that instead of writing an "off" entry that does nothing.
      const ownedHere = ownedAt(state, loc);
      const present = await currentAt(a, state).catch(() => ({} as Hashes));
      // A stub enplace wrote is not a definition (currentAt drops it), so this also catches a stub replaced by hand.
      const theirs = wantHide.filter((n) => present[n] !== undefined && ownedHere[n] === undefined && !(a.strip ?? []).includes(n));
      if (theirs.length) {
        a.hide = wantHide.filter((n) => !theirs.includes(n));
        need(`own-hide\0${a.file}`, {
          reason_code: "cannot_enforce", agent: leverAgent, scope: a.scope,
          action: `${a.file} defines ${theirs.map((n) => `mcp:${n}`).join(", ")} itself, so ${NAME} cannot hide it in ${a.scope}. Remove that definition or change the entry.`,
        });
      }
    }
    if (a.kind !== "claude" && t.checkout && t.base && (items.length || wantHide.length)) {
      for (const agent of agents) {
        const def = registry[agent]!;
        if (!def.requiresProjectTrust || projectTrusted(def, t.base, env)) continue;
        if (join(t.base, def.mcp.project ?? "") !== a.file) continue;
        need(`trust-project\0${agent}\0${t.base}`, {
          reason_code: "pi_untrusted", agent, scope: a.scope,
          action: `${agent} will not load ${a.file} until you trust ${t.base}. Open ${agent} there and answer Trust, or start it with --approve.`,
        });
      }
    }
    if (a.kind === "codex" && t.checkout && (items.length || wantHide.length)) {
      const config = expandHome(registry.codex?.mcp.user ?? `${envDir(env, "CODEX_HOME", "~/.codex")}/config.toml`);
      if (!codexTrusted((await readOrNull(config).catch(() => null)) ?? "", t.checkout.path)) {
        if (wantHide.length) {
          a.hide = [];
          need(`trust-hide\0${t.checkout.path}`, {
            reason_code: "cannot_enforce", agent: "codex", scope: a.scope,
            action: `Codex reads ${a.file} only in a trusted project, so ${NAME} cannot hide ${wantHide.map((n) => `mcp:${n}`).join(", ")} in ${t.checkout.path}. Trust the project in Codex or change the entry.`,
          });
        }
        if (items.length) need(`trust\0${t.checkout.path}`, {
          reason_code: "codex_untrusted", agent: "codex", scope: a.scope,
          action: `Codex ignores ${a.file} until it trusts ${t.checkout.path}. Open Codex there and trust the project.`,
        });
      }
    }
    let r: Reconcile & { move: string[] };
    try {
      r = await previewMcp(a, state, !!opts.hold);
    } catch (e) {
      need(`read\0${loc}`, { reason_code: "mcp_failed", scope: a.scope, action: `Could not read ${a.kind === "claude" ? a.config : a.file} (${safeMessage(e)}); fix it, then sync again.` });
      continue;
    }
    for (const n of r.held) {
      plan.unchanged.push({ items: [`mcp:${n}`], reason_code: "removal_pending", reason: `mcp:${n} is missing from ${where(a)}; ${NAME} left it out until a sync can capture the removal` });
    }
    const owned = ownedAt(state, loc);
    const pendingHide = (a.kind === "claude" ? [] : (a.hide ?? []));
    const quiet = !pendingAddAt(state, loc).length && !r.set.length && !r.remove.length && !r.hand.length && !r.collide.length && !r.stuck.length && !r.move.length &&
      JSON.stringify(r.own) === JSON.stringify(Object.fromEntries(Object.entries(owned).sort())) &&
      pendingHide.filter((n) => !hideOwned.includes(n)).length === 0 && hideOwned.filter((n) => !pendingHide.includes(n)).length === 0 &&
      (a.kind === "claude" || (!a.repoOver?.length && JSON.stringify(a.repoOff ?? []) === JSON.stringify(readOff(state, locOf(a)))));
    if (quiet) {
      if (items.length) plan.unchanged.push({ items, reason_code: "in_sync", reason: `${where(a)} already matches ${NAME}.toml` });
      continue;
    }
    plan.actions.push(a);
    if (a.kind !== "claude" && t.checkout && !a.overlay) {
      const x = excludes.get(t.checkout.path) ?? { co: t.checkout, paths: [] };
      if (items.length || pendingHide.length) x.paths.push(a.file);
      excludes.set(t.checkout.path, x);
    }
  }

  for (const l of lockedNeeds) if (needsUnlock.has(l.server) || absentCred.has(l.server)) need(l.key, l.need);

  if (scope === "all") {
    const claudeAgents = agents.map((a) => registry[a]!).filter((d) => d.mcp.format === "claude");
    try {
      const c = await planConnectors(deviceExternal(device), claudeAgents, state, env);
      if (c.action) plan.actions.push(c.action);
      plan.unchanged.push(...c.unchanged);
    } catch (e) {
      need("read\0connectors", { reason_code: "mcp_failed", action: `Could not read Claude settings.json (${safeMessage(e)}); fix it, then sync again.` });
    }
  }

  for (const { co, paths } of excludes.values()) {
    plan.actions.push(await excludeAction(co, paths));
  }
  for (const d of await (opts.inBothStores ?? secretsInBothStores)([...secretCache.keys()])) {
    need(`two-stores\0${d.name}`, {
      reason_code: "secret_in_two_stores",
      action: `${d.name} is in both ${d.store} and ${d.file}. A session that cannot reach ${d.store}, such as one over SSH, uses the file copy, so agents can get a different value depending on where sync runs. Delete ${d.name} from ${d.file}; if the file copy is the value you want, first run ${NAME} secret set ${d.name} from a desktop session.`,
    });
  }
  return plan;
}

const errText = safeMessage;

export async function applyMcp(actions: McpAction[], state: State, opts: McpApplyOptions = {}): Promise<McpResult> {
  const out: McpResult = { changed: [], needsYou: [], unchanged: [], outcomes: [] };
  const agentOf = (a: Located) => (a.kind === "claude" ? "claude" : a.kind === "codex" ? "codex" : (a.agent ?? "pi"));
  const seen = (a: Located, n: string, before: string, after: string, state: "applied" | "unchanged" | "failed", reason_code?: string) =>
    out.outcomes.push({ item: `mcp:${n}`, agent: agentOf(a), scope: a.scope, layer: "config", before, after, state, reason_code, file: a.kind === "claude" ? undefined : a.file });
  const report = (a: Located, r: Reconcile, current: Hashes) => {
    for (const n of r.set) {
      out.changed.push({ operation: n in current ? "mcp_update" : "mcp_add", item: `mcp:${n}`, summary: `Wrote mcp:${n} to ${where(a)}` });
      seen(a, n, n in current ? "outdated" : "absent", "enabled", "applied");
    }
    for (const n of r.remove) {
      out.changed.push({ operation: "mcp_remove", item: `mcp:${n}`, summary: `Removed mcp:${n} from ${where(a)}` });
      seen(a, n, "enabled", "absent", "applied");
    }
    for (const n of r.hand) {
      out.needsYou.push({ reason_code: "managed_field_changed", scope: a.scope, action: `${where(a)}: mcp:${n} changed outside ${NAME}. Choose which value to keep, then sync again.` });
      seen(a, n, "enabled", "enabled", "failed", "managed_field_changed");
    }
    for (const n of r.stuck) {
      out.needsYou.push({ reason_code: "outside_region", scope: a.scope, action: `${where(a)} defines mcp:${n} outside the ${NAME} region. Remove it there by hand.` });
      seen(a, n, "enabled", "enabled", "failed", "outside_region");
    }
    for (const n of r.collide) {
      out.needsYou.push({ reason_code: "definition_conflict", scope: a.scope, action: `${where(a)} already defines mcp:${n} differently. Choose which definition to keep for mcp:${n}.` });
      seen(a, n, "absent", "absent", "failed", "definition_conflict");
    }
  };
  const fail = (path: string, e: unknown, agent = "all", scope = "user", item = "") => {
    if (e instanceof OverlayBusyError) {
      out.unchanged.push({ items: [], reason_code: "index_busy", reason: `git's index was busy, so ${NAME} wrote nothing to ${path}; the next sync tries again` });
      return;
    }
    if (e instanceof OverlayHandEditedError) {
      out.needsYou.push({ reason_code: "overlay_hand_edited", action: e.message });
      out.outcomes.push({ item, agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "overlay_hand_edited", file: path });
      return;
    }
    const code = e instanceof TrackedCheckError ? "tracked_check_failed" : e instanceof TrackedPathError ? "tracked_config"
      : e instanceof EditConflictError ? "write_conflict"
      : e instanceof CodexRegionError ? "managed_field_changed"
      : "mcp_failed";
    if (e instanceof TrackedPathError) out.needsYou.push({ reason_code: "tracked_config", action: `${path} is tracked. ${NAME} will not write it.` });
    else if (e instanceof TrackedCheckError) out.needsYou.push({ reason_code: "tracked_check_failed", action: `${path}: git could not check tracked status; nothing was written. Fix the checkout, then sync again.` });
    else if (e instanceof EditConflictError) out.needsYou.push({ reason_code: "write_conflict", action: `${path} kept changing while ${NAME} wrote it; nothing was written. Sync again.` });
    else if (e instanceof CodexRegionError) out.needsYou.push({ reason_code: "managed_field_changed", action: `${path}: ${e.message}. Fix the ${NAME} region by hand or delete it, then sync again.` });
    else out.needsYou.push({ reason_code: "mcp_failed", action: `Could not update ${path} (${errText(e)}); fix it, then sync again.` });
    // A destination that failed is not an applied change: say so instead of reporting the item as written.
    out.outcomes.push({ item, agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: code, file: path });
  };

  const excludes = actions.filter((a): a is ExcludeAction => a.kind === "exclude");
  const blocked: string[] = [];
  for (const x of excludes) {
    for (const p of x.paths) state.keys[`exclude:${p}`] = "1";
    try {
      await writeExclude(x, state);
    } catch (e) {
      blocked.push(...x.worktrees);
      for (const p of x.paths) delete state.keys[`exclude:${p}`];
      out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errText(e)}); fix it, then sync again.` });
    }
  }

  try {
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      if (a.kind === "connectors") {
        try {
          const r = await applyConnectors(a, state, opts);
          out.changed.push(...r.changed);
          out.needsYou.push(...r.needsYou);
        } catch (e) {
          fail(a.file, e, "claude", "user");
        }
        continue;
      }
      const loc = locOf(a);
      const owned = ownedFor(a, state);
      if (a.kind === "claude") {
        const current = await claudeCurrent(a.config, a.cwd, owned);
        const r = reconcile(current, a.desired, owned, [], !!opts.hold, a.hold, pendingAddAt(state, loc));
        const res = await runClaudeMcp(opts.run ?? runCommand, {
          scope: a.claudeScope, cwd: a.cwd, desired: a.desired, set: r.set, remove: [...r.remove, ...stripOf(a, current, r.own)], present: Object.keys(current), clientSecrets: a.clientSecrets,
        });
        const own = { ...r.own };
        const keep = (n: string) => {
          if (owned[n] !== undefined) own[n] = owned[n]!;
          else delete own[n];
        };
        if (res.missing) {
          [...r.set, ...r.remove].forEach(keep);
          out.needsYou.push({ reason_code: "claude_missing", scope: a.scope, action: `The claude command was not found; install Claude Code or put it on PATH, then sync again.` });
        }
        res.failed.forEach(keep);
        res.collide.forEach(keep);
        for (const n of res.failed) {
          out.needsYou.push({ reason_code: "mcp_failed", scope: a.scope, action: `claude mcp could not update ${n}; sync again, or fix it with claude mcp by hand.` });
        }
        // An entry enplace removed and could not re-add stays owned, but its absence must not read as a
        // removal: remember it as pending, retry on the next render, and clear it once the entry is back.
        const pending = new Set([...pendingAddAt(state, loc).filter((n) => current[n] === undefined), ...res.pendingAdd]);
        // A pre-add remove that failed or timed out may still have deleted the entry from ~/.claude.json.
        const suspect = res.failed.filter((n) => r.set.includes(n) && current[n] !== undefined && !pending.has(n));
        if (suspect.length) {
          try {
            const after = readClaudeMcp(await readFile(a.config, "utf8"), a.cwd);
            for (const n of suspect) if (!after || !(n in after)) pending.add(n);
          } catch {
            // unreadable config: leave pending as runClaudeMcp reported it
          }
        }
        for (const n of [...pending]) if (res.set.includes(n) || res.collide.includes(n) || !(n in a.desired)) pending.delete(n);
        setPendingAdd(state, loc, [...pending]);
        setOwned(state, loc, own);
        report(a, { ...r, set: res.set, remove: res.remove, collide: [...r.collide, ...res.collide] }, current);
        continue;
      }

      if (blocked.some((w) => inside(w, a.file))) continue;
      const codec = CODECS[a.kind];
      const hideOwnedH = hiddenAt(state, loc);
      try {
        const base = a.overlay ? await blobText(a.overlay.worktree, a.overlay.base) : null;
        if (a.overlay && base === null) throw new Error(`could not read the repo's version of ${a.file}`);
        const ownedOff = readOff(state, loc);
        let r: Reconcile | undefined;
        let current: Hashes = {};
        let blocked = false;
        let written: string | null | undefined;
        let hidden: string[] = [];
        let move: string[] = [];
        let text: string | null = null;
        let strip: string[] = [];
        await editFile(a.file, (given) => {
          // A repo definition the policy replaces goes first, so the codec writes the policy's own in its place.
          const over = a.repoOver ?? [];
          const cur = !over.length || given === null ? given
            : a.kind === "codex" ? removeCodexTables(given, over) : over.reduce((t, n) => setPath(t, ["mcpServers", n], undefined), given);
          text = cur;
          const v = codec.view(cur, owned, state.hashes[stampKey(a)], hiddenAt(state, loc));
          current = v.current;
          ({ r, strip } = withStrip(a, v.current, reconcile(v.current, a.desired, v.owned, v.fixed, !!opts.hold, a.hold)));
          move = (a.release ?? []).filter((n) => v.region?.includes(n));
          const clash = new Set(Object.keys(r.own));
          // A stripped definition that had replaced an off stub gets the stub back.
          const hideSet = (a.hide ?? []).filter((n) => (!hideOwnedH.includes(n) || strip.includes(n)) && !clash.has(n));
          const hideRemove = hideOwnedH.filter((n) => !(a.hide ?? []).includes(n));
          hidden = [...hideOwnedH.filter((n) => !hideRemove.includes(n)), ...hideSet].sort();
          const writes = r.set.length > 0 || r.remove.length > 0 || strip.length > 0 || hideSet.length > 0 || hideRemove.length > 0 || move.length > 0;
          blocked = (writes && !!v.edited) || (r.hand.length > 0 && !!codec.blockOnHand);
          written = blocked || !writes
            ? undefined
            : codec.write(cur, { desired: a.desired, set: r.set, remove: r.remove, own: r.own, hide: { set: hideSet, remove: hideRemove }, release: move, strip });
          if (a.overlay && !blocked) {
            const next = repoEdits(a, base!, written ?? cur ?? "", ownedOff);
            written = next === given ? undefined : next;
          }
          return written;
        }, a.overlay ? { ...opts, overlay: overlayWriter(state, a.file, a.overlay) } : opts);
        await keepPrivate(a.file, written ?? text);
        if (blocked) {
          if (!r!.hand.length) {
            out.needsYou.push({ reason_code: "hand_edited", scope: a.scope, action: `${a.file} has hand edits inside the ${NAME} region (mcp). Move them out of the region or delete that part, then sync again.` });
          }
          r = { ...r!, set: [], remove: [], own: owned };
          strip = [];
          hidden = hideOwnedH;
        } else if (codec.stamp && written !== undefined) {
          const st = codec.stamp(written);
          if (st === undefined) delete state.hashes[stampKey(a)];
          else state.hashes[stampKey(a)] = st;
        }
        setOwned(state, loc, r!.own);
        if (!blocked) setHidden(state, loc, hidden);
        if (!blocked && a.overlay) {
          const off = a.repoOff ?? [];
          if (off.length) state.keys[`${OFF}${loc}`] = JSON.stringify(off);
          else delete state.keys[`${OFF}${loc}`];
          for (const n of off.filter((x) => !ownedOff.includes(x))) {
            out.changed.push({ operation: "mcp_hide", item: `mcp:${n}`, summary: `Turned the repo's mcp:${n} off in ${a.file}` });
            out.outcomes.push({ item: `mcp:${n}`, agent: agentOf(a), scope: a.scope, layer: "config", before: "enabled", after: "disabled", state: "applied", file: a.file });
          }
          for (const n of ownedOff.filter((x) => !off.includes(x))) {
            out.changed.push({ operation: "mcp_unhide", item: `mcp:${n}`, summary: `Put the repo's setting for mcp:${n} back in ${a.file}` });
            out.outcomes.push({ item: `mcp:${n}`, agent: agentOf(a), scope: a.scope, layer: "config", before: "disabled", after: "enabled", state: "applied", file: a.file });
          }
        }
        if (Object.keys(r!.own).length === 0 && !hidden.length) delete state.keys[`exclude:${a.file}`];
        report(a, { ...r!, remove: [...r!.remove, ...strip] }, current);
        if (!blocked && written !== undefined) {
          for (const n of move) out.changed.push({ operation: "mcp_release", item: `mcp:${n}`, summary: `Moved mcp:${n} out of the ${NAME} region in ${a.file}` });
        }
        for (const n of hidden.filter((x) => !hideOwnedH.includes(x))) {
          out.changed.push({ operation: "mcp_hide", item: `mcp:${n}`, summary: `Hid mcp:${n} in ${a.scope}` });
          out.outcomes.push({ item: `mcp:${n}`, agent: agentOf(a), scope: a.scope, layer: "config", before: "enabled", after: "disabled", state: "applied", file: a.file });
        }
        for (const n of hideOwnedH.filter((x) => !hidden.includes(x))) {
          out.changed.push({ operation: "mcp_unhide", item: `mcp:${n}`, summary: `Showed mcp:${n} in ${a.scope} again` });
          out.outcomes.push({ item: `mcp:${n}`, agent: agentOf(a), scope: a.scope, layer: "config", before: "disabled", after: "enabled", state: "applied", file: a.file });
        }
      } catch (e) {
        fail(a.file, e, agentOf(a), a.scope);
      }
    }
  } finally {
    for (const x of excludes) {
      if (blocked.some((w) => x.worktrees.includes(w))) continue;
      try {
        await writeExclude(x, state);
      } catch (e) {
        out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errText(e)}); fix it, then sync again.` });
      }
    }
    const blockedStore = saveState(state);
    if (blockedStore) out.needsYou.push(blockedStore);
  }
  return out;
}
