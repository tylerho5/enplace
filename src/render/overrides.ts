import { lstatSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  CodexRegionError, codexPartHash, codexRawPartHash, disabledOutsideRegion, enabledOutsideRegion, PLUGINS_PART, pluginsBody, readCodexPlugins, readCodexRegion,
  repairCodexRegion, replaceCodexPart, setCodexPluginEnabled, SKILLS_PART, skillsConfigBody,
} from "../agents/codex.js";
import { activeAgents, loadRegistry, projectTrusted, type AgentDef, type Env, type PluginToggleLever } from "../agents/registry.js";
import { readMcpJson } from "../agents/pi.js";
import { expandHome, listLibrary, type Checkout, type Device } from "../device.js";
import { editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { setMember, setPath } from "../jsonedit.js";
import { NAME } from "../name.js";
import { agentLabel, type Change, type NeedsYou, type Unchanged } from "../output.js";
import { effective, repoChoice } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
import { blobText, indexedText } from "../gitindex.js";
import { adoptOverlay, lostOverlay, OverlayBusyError, OverlayHandEditedError, overlayGate, overlayWriter, parkedReason, type Lost } from "../overlay.js";
import { saveState, type State } from "../state.js";
import { mcpLocation, ownedAt } from "../surfaces.js";
import { gitPath } from "../worktrees.js";
import { fallbackLinks, inside, realish, repoSkillFolders, writeExclude, type ExcludeAction } from "./links.js";
import type { RenderOutcome } from "./outcome.js";
import { pluginSkills, pluginStates, type PluginStates } from "./plugin-state.js";

export * from "./exports.js";

const PART = SKILLS_PART;
const HAND = `${SKILLS_PART}-hand`;

export interface JsonOverride {
  kind: "json";
  file: string;
  key: string;
  shape: "list" | "map";
  entries: string[];
  tracked: string;
  scope: string;
  agent: string;
  // map entries written "on" instead of "off"
  on?: string[];
  // set when the file is tracked and enplace edits it under skip-worktree
  overlay?: Overlaid;
  // set when the file holds enplace's own edit but its record is gone: apply records it again
  lost?: Lost & { owned: string[]; on: string[] };
  // the kind of item each entry names; skill when absent
  item?: "mcp";
}

export interface Overlaid {
  worktree: string;
  rel: string;
  base: string;
}

export interface CodexOverride {
  kind: "codex";
  file: string;
  entries: string[];
  // worktrees this file belongs to; scopeId is the repo scope reported in effects
  scope: string[];
  scopeId: string;
}

export interface PluginWant {
  id: string;
  item: string;
  on: boolean;
}

// One plugin settings file of one agent. In a checkout, entries enplace owns that `want` drops are removed, except `keep`,
// which stay owned and as the file has them; at user scope, `restore` puts back the recorded prior value and `drop` forgets
// the prior of a plugin gone from this device.
export interface PluginAction {
  kind: "plugin";
  lever: PluginToggleLever["kind"];
  agent: string;
  scope: string;
  file: string;
  checkout: boolean;
  want: PluginWant[];
  restore: PluginWant[];
  drop: string[];
  keep: string[];
  items: Record<string, string>;
  overlay?: Overlaid;
}

export type OverrideAction = JsonOverride | CodexOverride | PluginAction | ExcludeAction;

export interface OverridePlan {
  actions: OverrideAction[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

export interface OverrideResult {
  changed: Change[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
  outcomes: RenderOutcome[];
}

const ownedKey = (file: string, key: string) => `override:${file}:${key}`;
export const readOwned = (state: State, file: string, key: string): string[] => {
  try {
    return JSON.parse(state.keys[ownedKey(file, key)] ?? "[]") as string[];
  } catch {
    return [];
  }
};
// The owned map entries enplace wrote "on"; it wrote the others "off".
export const onKey = (key: string) => `${key}:on`;
// The entries a json file already held with the wanted value: enplace leaves them as the user's and counts them as satisfied.
const handKey = (key: string) => `${key}:hand`;
const recorded = (state: State, file: string, key: string) => [key, handKey(key)].some((k) => readOwned(state, file, k).length > 0);
const writeOwned = (state: State, file: string, key: string, owned: string[], on = readOwned(state, file, onKey(key))) => {
  const put = (k: string, v: string[]) => {
    if (v.length) state.keys[ownedKey(file, k)] = JSON.stringify([...v].sort());
    else delete state.keys[ownedKey(file, k)];
  };
  put(key, owned);
  put(onKey(key), on.filter((e) => owned.includes(e)));
};
// One checkout file can hold entries for several levers; its git exclude stays while any of them is owned.
const ownsAny = (state: State, file: string) => Object.keys(state.keys).some((k) => k.startsWith(`override:${file}:`) && !k.endsWith(":hand"));

const realDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

function duplicateFolders(root: string, visible: Set<string>): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names.filter((n) => visible.has(n) && realDir(join(root, n)) && existsSync(join(root, n, "SKILL.md"))).sort();
}

// Two skill folders with the same files and bytes; a repo copy like that needs no hiding.
function sameTree(a: string, b: string): boolean {
  try {
    const ea = readdirSync(a, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).sort((x, y) => x.name.localeCompare(y.name));
    const eb = readdirSync(b, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).sort((x, y) => x.name.localeCompare(y.name));
    if (ea.map((e) => e.name).join("/") !== eb.map((e) => e.name).join("/")) return false;
    return ea.every((e, i) => {
      const [pa, pb] = [join(a, e.name), join(b, eb[i]!.name)];
      if (e.isDirectory() !== eb[i]!.isDirectory()) return false;
      return e.isDirectory() ? sameTree(pa, pb) : readFileSync(pa).equals(readFileSync(pb));
    });
  } catch {
    return false;
  }
}

// Skills linked at the agent's user scope as the fallback for a checkout whose skill folder is shared with other agents.
// The user settings turn them off and each checkout that sees them turns them back on.
function soloAtUser(def: AgentDef, state: State): string[] {
  const roots = def.skillRoots.user.map((r) => realish(expandHome(r.path)));
  return [...new Set(fallbackLinks(state).filter((p) => roots.includes(dirname(p))).map((p) => basename(p)))].sort();
}

export function planUserOverrides(policy: Policy, state: State, env: Env = process.env): JsonOverride[] {
  const registry = loadRegistry(policy, env);
  return activeAgents(policy).filter((a) => registry[a]?.skillHide).flatMap((a): JsonOverride[] => {
    const lever = registry[a]!.skillHide!;
    const file = expandHome(lever.user);
    const entries = soloAtUser(registry[a]!, state);
    if (!entries.length && !recorded(state, file, lever.key)) return [];
    return [{ kind: "json", file, key: lever.key, shape: "map", entries, tracked: "cannot_enforce", scope: "user", agent: a }];
  });
}

export async function planOverrides(
  policy: Policy, device: Device, co: Checkout, state: State, env: Env = process.env,
  plugins: PluginStates = pluginStates(policy, device, state, env),
): Promise<OverridePlan> {
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const library = listLibrary(device.repo);
  const plan: OverridePlan = { actions: [], needsYou: [], unchanged: [] };
  const scopeId = `repo:${co.identity ?? co.path}`;
  const visible = (a: string) =>
    new Set([...effective(policy, a, co.identity).skills, ...effective(policy, a, null).skills].filter((s) => library.has(s)));

  const userVisible = (a: string) => new Set(effective(policy, a, null).skills);
  // What the entry asks for the repo's own copy of a skill the checkout ships.
  const choice = (a: string, s: string) => (co.identity ? repoChoice(policy, `skill:${s}`, a, co.identity, true) : null);
  const hideable = (a: string, wt: string, folders: string[]): string[] => {
    const def = registry[a]!;
    const placed = (f: string) =>
      Object.keys(state.links).some((p) => basename(p) === f && inside(wt, p) && def.skillRoots.project.some((r) => join(wt, r.path) === dirname(p)));
    const ok = folders.filter((f) => userVisible(a).has(f) || placed(f));
    for (const f of folders.filter((x) => !ok.includes(x))) {
      plan.needsYou.push({
        reason_code: "personal_copy_unreachable", agent: a, scope: scopeId,
        action: `${f} is visible to ${a} only through the repo copy in ${wt}, and the personal copy is not linked for ${a} there. Give ${f} at user scope or remove the repo copy through repo review.`,
      });
    }
    return ok;
  };

  const codexDef = agents.map((a) => registry[a]!).find((d) => d.hideRepoCopy?.kind === "codex-skills-config");
  const codexFile = codexDef?.hideRepoCopy ? expandHome(codexDef.hideRepoCopy.file) : null;
  const codexEntries: string[] = [];
  let sawJson = false;
  const jsonFiles: string[] = [];

  // A skill linked at user scope that a repo-scoped deny or a plugin on in this checkout takes over: an agent with a
  // skill lever turns the copy off there, and one without a lever has already been demoted to the checkout by planLinks.
  const { inventory } = plugins;
  const [userOn, hereOn] = await Promise.all([plugins.at(null), plugins.at(co)]);
  const hidden = (a: string): string[] => {
    const at = new Set(effective(policy, a, co.identity).skills);
    const atUser = pluginSkills(inventory, a, userOn[a]);
    const here = pluginSkills(inventory, a, hereOn[a]);
    return effective(policy, a, null).skills.filter((s) => library.has(s) && !atUser.has(s) && (!at.has(s) || here.has(s))).sort();
  };
  const shown = (a: string): string[] => {
    const at = new Set(effective(policy, a, co.identity).skills);
    const here = pluginSkills(inventory, a, hereOn[a]);
    return soloAtUser(registry[a]!, state).filter((s) => at.has(s) && !here.has(s));
  };
  // A project copy that duplicates a link the agent really has at user scope is hidden by its own lever.
  // Rule-level visibility is not enough: an agent demoted to the checkout has no user copy to prefer.
  const ownedFolders = (a: string, root: string): string[] => {
    const roots = registry[a]!.skillRoots.user.map((r) => realish(expandHome(r.path)));
    const atUser = new Set(Object.keys(state.links).filter((p) => roots.includes(dirname(p))).map((p) => basename(p)));
    const real = realish(root);
    return Object.keys(state.links)
      .filter((p) => dirname(p) === real || dirname(p) === root)
      .map((p) => basename(p))
      .filter((n) => atUser.has(n) && existsSync(join(root, n)));
  };

  interface Want { file: string; key: string; shape: "list" | "map"; entries: Set<string>; hide: Set<string>; on: Set<string>; tracked: string; agent: string; wt: string; item?: "mcp" }
  const wants = new Map<string, Want>();
  const want = (file: string, key: string, shape: Want["shape"], tracked: string, agent: string, wt: string, item?: "mcp"): Want => {
    const id = `${file}\0${key}`;
    if (!wants.has(id)) wants.set(id, { file, key, shape, entries: new Set(), hide: new Set(), on: new Set(), tracked, agent, wt, ...(item ? { item } : {}) });
    return wants.get(id)!;
  };
  // Servers the checkout's own .mcp.json defines that the policy turns off for the agent here; enplace's own entries excluded.
  const repoMcpOff = (a: string, wt: string, source: string): string[] => {
    const file = join(wt, source);
    let names: string[];
    try {
      names = Object.keys(readMcpJson(readFileSync(file, "utf8")));
    } catch {
      return [];
    }
    const mine = ownedAt(state, mcpLocation("json", file));
    const on = new Set(effective(policy, a, co.identity).mcp);
    return names.filter((n) => policy.reach[`mcp:${n}`] && !on.has(n) && mine[n] === undefined && (co.identity === null || repoChoice(policy, `mcp:${n}`, a, co.identity, true) === "disable"));
  };

  // Notes about the repo rather than one worktree, so a linked worktree does not repeat them.
  const noSwitch = new Map<string, Set<string>>();
  const trackedSaid = new Set<string>();
  for (const wt of co.worktrees) {
    for (const a of agents) {
      const def = registry[a]!;
      const hide = def.hideRepoCopy;
      const families = def.skillRoots.project.filter((r) => r.kind === "family").map((r) => join(wt, r.path));
      const kept = (f: string) => choice(a, f) !== "subscribe";
      if (hide?.kind === "pi-settings-filter") {
        const dups = families.flatMap((root) => [...duplicateFolders(root, visible(a)), ...ownedFolders(a, root)]).filter(kept);
        const off = families.flatMap(repoSkillFolders).filter((f) => choice(a, f) === "disable");
        const w = want(join(wt, hide.file), hide.key, "list", "no_local_lever", a, wt);
        for (const f of hideable(a, wt, [...new Set(dups)])) w.entries.add(`!${f}`);
        for (const f of off) w.entries.add(`!${f}`);
      } else if (hide?.kind === "codex-skills-config") {
        for (const root of families) {
          const off = repoSkillFolders(root).filter((f) => choice(a, f) === "disable");
          for (const f of [...hideable(a, wt, duplicateFolders(root, visible(a)).filter(kept)), ...off]) codexEntries.push(join(root, f, "SKILL.md"));
        }
      }
      if (!hide && !def.skillHide) {
        const off = def.skillRoots.project.flatMap((r) => repoSkillFolders(join(wt, r.path))).filter((f) => choice(a, f) === "disable");
        for (const f of off) noSwitch.set(a, (noSwitch.get(a) ?? new Set()).add(f));
      }
      if (def.mcpjsonHide) {
        const w = want(join(wt, def.mcpjsonHide.file), def.mcpjsonHide.key, "list", "cannot_enforce", a, wt, "mcp");
        for (const n of repoMcpOff(a, wt, def.mcpjsonHide.source)) w.entries.add(n);
      }
      if (def.skillHide) {
        const w = want(join(wt, def.skillHide.file), def.skillHide.key, "map", "cannot_enforce", a, wt);
        // "off" is keyed by name, so a subscribed skill the checkout ships stays out of the list or it turns the repo's copy off.
        const shipped = new Set(def.skillRoots.project.flatMap((r) => repoSkillFolders(join(wt, r.path))));
        for (const n of hidden(a).filter((h) => !(shipped.has(h) && choice(a, h) === "subscribe"))) {
          w.entries.add(n);
          w.hide.add(n);
        }
        for (const n of shown(a)) {
          w.entries.add(n);
          w.on.add(n);
        }
        // A committed "off" for a skill the entry turns on here: settle would put the repo's bytes back, so the lever holds an owned "on".
        const on = new Set(effective(policy, a, co.identity).skills);
        const owned = readOwned(state, w.file, w.key);
        for (const rel of [def.skillHide.file, def.skillHide.shared]) {
          for (const n of committedOff(await indexedText(wt, rel), w.key).filter((x) => on.has(x) && !w.hide.has(x))) {
            if (rel === def.skillHide.shared || owned.includes(n)) {
              w.entries.add(n);
              w.on.add(n);
              continue;
            }
            if (trackedSaid.has(`${a}\0${rel}\0${n}`)) continue;
            trackedSaid.add(`${a}\0${rel}\0${n}`);
            plan.needsYou.push({
              reason_code: "tracked_settings", agent: a, scope: scopeId,
              action: `${join(wt, rel)} is tracked and turns skill:${n} off, which its entry turns on for ${agentLabel(a)} here, and ${NAME} does not overwrite a value it did not write. Remove it from the repo, or turn ${n} off in the entry.`,
            });
          }
        }
        // skillOverrides is keyed by name: "off" turns every copy off, and nothing prefers the repo's copy over yours.
        for (const r of def.skillRoots.project) {
          for (const f of repoSkillFolders(join(wt, r.path))) {
            const c = choice(a, f);
            if (c === "disable") {
              w.entries.add(f);
              w.hide.add(f);
              continue;
            }
            if (c !== "subscribe" || !library.has(f) || !userVisible(a).has(f) || sameTree(join(wt, r.path, f), library.get(f)!)) continue;
            plan.needsYou.push({
              reason_code: "cannot_enforce", agent: a, scope: scopeId,
              action: `${a} loads both copies of ${f} in ${wt} and has no way to prefer the repo's. Turn yours off for ${a} there with ${NAME} deny skill:${f} --agent ${a} --repo ${co.identity}, which also turns the repo's off, or leave both on.`,
            });
          }
        }
      }
    }
  }

  // The agent has no switch at all, so this is a reach gap, not a cell a change command could fix.
  for (const [a, folders] of noSwitch) {
    const ids = [...folders].sort().map((f) => `skill:${f}`);
    plan.unchanged.push({
      items: ids, reason_code: "reach_gap", agent: a, scope: scopeId,
      reason: `${agentLabel(a)} loads the repo's own copy of ${ids.join(", ")} in ${co.identity ?? co.path}, which their entries turn off there, because ${agentLabel(a)} has no switch to turn off one skill of a repo`,
    });
  }

  for (const wt of co.worktrees) {
    for (const w of wants.values()) {
      if (w.wt !== wt) continue;
      const entries = [...w.entries].sort();
      if (entries.length === 0 && !recorded(state, w.file, w.key)) continue;
      const def = registry[w.agent]!;
      const gate = await overlayGate(wt, w.file, state, !def.requiresProjectTrust || projectTrusted(def, wt, env));
      if (gate.kind === "refused") {
        if (gate.needsYou.reason_code === "skip_worktree_foreign" && entries.length) {
          const on = entries.filter((e) => w.on.has(e));
          const a: JsonOverride = { kind: "json", file: w.file, key: w.key, shape: w.shape, entries, tracked: w.tracked, scope: scopeId, agent: w.agent, ...(on.length ? { on } : {}), ...(w.item ? { item: w.item } : {}) };
          const edit = editJson(a, { file: "", links: {}, keys: {}, hashes: {} });
          const lost = await lostOverlay(wt, w.file, state, w.key, edit.transform);
          if (lost) {
            const overlay = { worktree: lost.worktree, rel: lost.rel, base: lost.base };
            plan.actions.push({ ...a, overlay, lost: { ...lost, owned: edit.owned, on: edit.on } });
            continue;
          }
        }
        plan.needsYou.push({ ...gate.needsYou, agent: w.agent, scope: scopeId });
        continue;
      }
      if (gate.kind === "parked") {
        plan.unchanged.push({ items: [], reason_code: "overlay_parked", reason: parkedReason(w.file, gate.why) });
        continue;
      }
      if (gate.kind === "skip") {
        if (entries.length) {
          plan.needsYou.push({
            reason_code: "pi_untrusted", agent: w.agent, scope: scopeId,
            action: `${w.agent} will not load project resources from ${wt} until you trust that folder. Open ${w.agent} there and answer Trust, or start it with --approve.`,
          });
        }
        continue;
      }
      if (gate.kind === "overlay") {
        const on = entries.filter((e) => w.on.has(e));
        const overlay = { worktree: gate.worktree, rel: gate.rel, base: gate.base };
        plan.actions.push({ kind: "json", file: w.file, key: w.key, shape: w.shape, entries, tracked: w.tracked, scope: scopeId, agent: w.agent, overlay, ...(on.length ? { on } : {}), ...(w.item ? { item: w.item } : {}) });
        continue;
      }
      sawJson = true;
      jsonFiles.push(w.file);
      const on = entries.filter((e) => w.on.has(e));
      plan.actions.push({ kind: "json", file: w.file, key: w.key, shape: w.shape, entries, tracked: w.tracked, scope: scopeId, agent: w.agent, ...(on.length ? { on } : {}), ...(w.item ? { item: w.item } : {}) });
    }
  }

  if (codexFile) {
    const entries = [...new Set(codexEntries)].sort();
    const ownedHere = [...readOwned(state, codexFile, PART), ...readOwned(state, codexFile, HAND)].filter((p) => co.worktrees.some((w) => inside(w, p)));
    if (entries.length || ownedHere.length) plan.actions.push({ kind: "codex", file: codexFile, entries, scope: co.worktrees, scopeId });
  }

  if (sawJson && co.worktrees.length) {
    plan.actions.push({ kind: "exclude", file: await gitPath(co.path, "info/exclude"), worktrees: co.worktrees, paths: jsonFiles });
  }
  return plan;
}

export async function exactLost(policy: Policy, device: Device, checkouts: Checkout[], state: State, env: Env): Promise<Set<string>> {
  const out = new Set<string>();
  for (const co of checkouts) {
    for (const a of (await planOverrides(policy, device, co, state, env)).actions) {
      if (a.kind === "json" && a.lost) out.add(a.file);
    }
  }
  return out;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export interface AdoptOverridesResult {
  changed: Change[];
  needsYou: NeedsYou[];
}

// Map entries count when they hold the given value, or either value enplace writes.
function jsonEntries(text: string, key: string, value?: (e: string) => string): string[] {
  const doc: unknown = JSON.parse(text);
  const v = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)[key] : undefined;
  const has = (x: unknown, k: string) => (value ? x === value(k) : x === "off" || x === "on");
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string")
    : typeof v === "object" && v !== null ? Object.keys(v).filter((k) => has((v as Record<string, unknown>)[k], k)) : [];
}

// The names a committed settings file turns "off"; none where the file is untracked or not JSON.
function committedOff(text: string | null | undefined, key: string): string[] {
  if (!text) return [];
  try {
    return jsonEntries(text, key, () => "off");
  } catch {
    return [];
  }
}

const readEntries = async (file: string, key: string): Promise<string[] | null> => {
  try {
    const text = await readText(file);
    return text === null ? [] : jsonEntries(text, key);
  } catch {
    return null;
  }
};

// Pi entries already present become owned; Codex entries outside the region stay hand-written and are only remembered.
export async function adoptOverrides(actions: OverrideAction[], state: State): Promise<AdoptOverridesResult> {
  const out: AdoptOverridesResult = { changed: [], needsYou: [] };
  for (const a of actions) {
    if (a.kind === "exclude" || a.kind === "plugin") continue;
    let present: string[];
    try {
      const text = await readText(a.file);
      if (text === null) continue;
      if (a.kind === "codex") present = disabledOutsideRegion(text);
      else present = jsonEntries(text, a.key, (e) => (a.on?.includes(e) ? "on" : "off"));
    } catch (e) {
      out.needsYou.push({ reason_code: "override_failed", action: `Could not read ${a.file} (${e instanceof SyntaxError ? "not valid JSON" : errCode(e)}); fix it, then import again.` });
      continue;
    }
    const key = a.kind === "codex" ? HAND : a.key;
    const owned = readOwned(state, a.file, key);
    const adopt = a.entries.filter((e) => present.includes(e) && !owned.includes(e));
    if (!adopt.length) continue;
    writeOwned(state, a.file, key, [...owned, ...adopt], [...readOwned(state, a.file, onKey(key)), ...adopt.filter((e) => a.kind === "json" && a.on?.includes(e))]);
    for (const e of adopt) {
      out.changed.push({
        operation: "own", item: `skill:${folderOf(e)}`,
        summary: a.kind === "codex" ? `Keep the hand-written ${e} in ${a.file}; it already hides the repo copy` : `Take ownership of ${e} in ${a.file}`,
      });
    }
  }
  return out;
}

const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
const folderOf = (entry: string) => (entry.endsWith("SKILL.md") ? basename(dirname(entry)) : entry.replace(/^!/, ""));

interface JsonEdit {
  transform: (cur: string | null) => string | null | undefined;
  // what the state recorded before: the entries enplace wrote, and the ones it left as the user's
  was: string[];
  wasKept: string[];
  owned: string[];
  on: string[];
  hand: string[];
  prior: Record<string, unknown>;
  flipped: string[];
  kept: string[];
  wrong: Wrong[];
  // kept entries the policy no longer wants, which the file still holds
  left: string[];
}

// An entry enplace did not write stays the user's ("hand" or "wrong"), since a copied file and a hand edit look the same.
type Seat = "ours" | "edited" | "hand" | "wrong" | "free";
const seat = (owned: boolean, held: unknown, wrote: unknown, want: unknown): Seat =>
  owned ? (held === wrote ? "ours" : "edited") : held === undefined ? "free" : held === want ? "hand" : "wrong";

// The one place that decides what a sync does with a json override file. Sync writes what transform returns, and status compares it with the file.
function editJson(a: JsonOverride, state: State): JsonEdit {
  const owned = readOwned(state, a.file, a.key);
  const ownedOn = readOwned(state, a.file, onKey(a.key));
  const wasKept = readOwned(state, a.file, handKey(a.key));
  const list = a.shape === "list";
  const want = (e: string) => (list ? true : a.on?.includes(e) ? "on" : "off");
  const wrote = (e: string) => (list ? true : ownedOn.includes(e) ? "on" : "off");
  // A tracked file is never deleted: the key goes, and settle puts the repo's bytes back.
  const mayDelete = !a.overlay;
  const edit: JsonEdit = { transform: () => undefined, was: owned, wasKept, owned, on: ownedOn, hand: [], prior: {}, flipped: [], kept: [], wrong: [], left: [] };
  edit.transform = (cur) => {
    let obj: Record<string, unknown> = {};
    if (cur !== null && cur.trim() !== "") {
      const parsed: unknown = JSON.parse(cur);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not a JSON object");
      obj = parsed as Record<string, unknown>;
    }
    const had = obj[a.key];
    if (had !== undefined && (list ? !Array.isArray(had) : !isObj(had))) throw new Error(`${a.key} is not ${list ? "an array" : "an object"}`);
    const arr = list ? (had as string[] | undefined) ?? [] : [];
    const m = list ? {} : (had as Record<string, unknown> | undefined) ?? {};
    const held = (e: string): unknown => (list ? arr.includes(e) || undefined : Object.hasOwn(m, e) ? m[e] : undefined);
    const seats = new Map(a.entries.map((e) => [e, seat(owned.includes(e), held(e), wrote(e), want(e))]));
    const of = (...s: Seat[]) => a.entries.filter((e) => s.includes(seats.get(e)!));
    // An owned entry the policy dropped goes only while the file still holds what enplace wrote.
    const drop = (e: string) => owned.includes(e) && !a.entries.includes(e) && held(e) === wrote(e);
    edit.hand = of("edited");
    edit.kept = of("hand");
    edit.wrong = of("wrong").map((entry) => ({ entry, had: held(entry), want: want(entry) }));
    edit.left = wasKept.filter((e) => !a.entries.includes(e) && held(e) !== undefined);
    edit.owned = of("ours", "edited", "free");
    let next: unknown;
    if (list) {
      const out = arr.filter((e) => !drop(e));
      out.push(...of("free"));
      next = out.length ? out : undefined;
    } else {
      const out = { ...m };
      for (const o of owned) if (drop(o)) delete out[o];
      // An owned entry still holding what enplace wrote may switch between "off" (a repo hide) and "on" (a fallback shown).
      for (const e of of("ours", "free")) out[e] = want(e);
      edit.prior = m;
      edit.flipped = of("ours").filter((e) => m[e] !== want(e));
      edit.on = edit.owned.filter((e) => (edit.hand.includes(e) ? ownedOn.includes(e) : want(e) === "on"));
      next = Object.keys(out).length ? out : undefined;
    }
    if (JSON.stringify(had) === JSON.stringify(next)) return undefined;
    const rest = Object.keys(obj).filter((k) => k !== a.key);
    if (next === undefined && rest.length === 0 && mayDelete) return cur === null || owned.length === 0 ? undefined : null;
    if (cur === null || cur.trim() === "") return `${JSON.stringify({ [a.key]: next }, null, 2)}\n`;
    return setMember(cur, a.key, next);
  };
  return edit;
}

type Wrong = { entry: string; had: unknown; want: unknown };
const conflicts = (file: string, wrong: Wrong[]): NeedsYou[] =>
  wrong.map(({ entry, had, want }) => ({
    reason_code: "hand_override_conflict",
    action: `${file} has ${entry} as ${JSON.stringify(had)}, but the policy wants ${JSON.stringify(want)}, and ${NAME} does not overwrite a value it did not write. Set it to ${JSON.stringify(want)} or delete it from ${file}, or change the policy to match.`,
  }));

const differs = (x: string[], y: string[]) => JSON.stringify([...x].sort()) !== JSON.stringify([...y].sort());

// Status asks the file what a sync would do to it: whether that writes the file or changes what enplace records about it, and what it asks the user.
export function inspectJson(a: JsonOverride, state: State, text: string | null): { pending: boolean; writes: boolean; needsYou: NeedsYou[] } {
  const edit = editJson(a, state);
  try {
    const next = edit.transform(text);
    return { pending: next !== undefined || differs(edit.owned, edit.was) || differs(edit.kept, edit.wasKept), writes: next !== undefined, needsYou: conflicts(a.file, edit.wrong) };
  } catch {
    return { pending: true, writes: true, needsYou: [] };
  }
}

interface CodexEdit {
  transform: (cur: string | null) => string | null | undefined;
  // what the state recorded before: the paths enplace wrote in the region, and the ones it left to the user's outside entries
  was: string[];
  wasKept: string[];
  owned: string[];
  hand: string[];
  // set by transform
  kept: string[];
  wrong: Wrong[];
  left: string[];
  handEdited: boolean;
}

// The one place that decides what a sync does with the Codex skills-config region. An outside entry for a path stays the user's and gets no second entry from enplace.
function editCodex(a: CodexOverride, state: State): CodexEdit {
  const was = readOwned(state, a.file, PART);
  const wasKept = readOwned(state, a.file, HAND);
  const inScope = (p: string) => a.scope.some((w) => inside(w, p));
  const wanted = [...was.filter((p) => !inScope(p)), ...a.entries].sort();
  const hashKey = `codex:${a.file}:${PART}`;
  const edit: CodexEdit = { transform: () => undefined, was, wasKept, owned: wanted, hand: wasKept, kept: [], wrong: [], left: [], handEdited: false };
  edit.transform = (cur) => {
    const text = cur ?? "";
    const off = new Set(disabledOutsideRegion(text));
    const on = new Set(enabledOutsideRegion(text));
    edit.kept = a.entries.filter((p) => off.has(p) && !on.has(p));
    edit.wrong = a.entries.filter((p) => on.has(p)).map((entry) => ({ entry, had: true, want: false }));
    edit.left = wasKept.filter((p) => inScope(p) && !a.entries.includes(p) && off.has(p));
    edit.owned = wanted.filter((p) => !off.has(p) && !on.has(p));
    edit.hand = [...wasKept.filter((p) => !inScope(p)), ...edit.kept];
    const body = readCodexRegion(text)[PART];
    const stamp = state.hashes[hashKey];
    edit.handEdited = false;
    if (body !== undefined && codexPartHash(body) !== stamp && codexRawPartHash(body) !== stamp) {
      edit.handEdited = body !== skillsConfigBody(edit.owned);
      return undefined;
    }
    return replaceCodexPart(text, PART, skillsConfigBody(edit.owned));
  };
  return edit;
}

const codexAsks = (a: CodexOverride, edit: CodexEdit): NeedsYou[] =>
  edit.handEdited
    ? [{ reason_code: "hand_edited", action: `${a.file} has hand edits inside the ${NAME} region (${PART}). Delete that part to let ${NAME} rewrite it, then sync again.` }]
    : [
      ...conflicts(a.file, edit.wrong),
      ...edit.left.map((p) => ({
        reason_code: "hand_override_left",
        action: `${a.file} still disables ${p} by hand, but the policy no longer hides that repo copy; remove it by hand from ${a.file}.`,
      })),
    ];

const regionAsk = (a: CodexOverride, e: CodexRegionError): NeedsYou => ({
  reason_code: "hand_edited", action: `${a.file}: ${e.message}. Fix the ${NAME} region by hand or delete it, then sync again.`,
});

// Status asks the file what a sync would do to it: whether that writes the file or changes what enplace records about it, and what it asks the user.
export function inspectCodex(a: CodexOverride, state: State, text: string | null): { pending: boolean; needsYou: NeedsYou[] } {
  const edit = editCodex(a, state);
  try {
    // sync moves `codex plugin add` tables out of the region in its capture stage, so status judges the file sync would render.
    const repaired = text === null ? null : repairCodexRegion(text, readOwned(state, a.file, PLUGINS_PART))?.text ?? text;
    const next = edit.transform(repaired);
    const pending = (next !== undefined && next !== (repaired ?? "")) || differs(edit.owned, edit.was) || differs(edit.hand, edit.wasKept);
    return { pending: !edit.handEdited && pending, needsYou: codexAsks(a, edit) };
  } catch (e) {
    return e instanceof CodexRegionError ? { pending: false, needsYou: [regionAsk(a, e)] } : { pending: true, needsYou: [] };
  }
}

export async function applyOverrides(actions: OverrideAction[], state: State): Promise<OverrideResult> {
  const out: OverrideResult = { changed: [], needsYou: [], unchanged: [], outcomes: [] };
  const fail = (path: string, e: unknown, agent = "all", scope = "user") => {
    if (e instanceof OverlayBusyError) {
      out.unchanged.push({ items: [], reason_code: "index_busy", reason: `git's index was busy, so ${NAME} wrote nothing to ${path}; the next sync tries again` });
    } else if (e instanceof OverlayHandEditedError) {
      out.needsYou.push({ reason_code: "overlay_hand_edited", action: e.message });
      out.outcomes.push({ item: "", agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "overlay_hand_edited", file: path });
    } else if (e instanceof TrackedCheckError) {
      out.needsYou.push({ reason_code: "tracked_check_failed", action: `${path}: git could not check tracked status; nothing was written. Fix the checkout, then sync again.` });
    } else if (e instanceof TrackedPathError) {
      out.needsYou.push({ reason_code: "tracked_path", action: `${path} is tracked by git; ${NAME} never writes tracked paths.` });
      out.outcomes.push({ item: "", agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "tracked_path", file: path });
    } else {
      out.needsYou.push({ reason_code: "override_failed", action: `Could not update ${path} (${errCode(e)}); fix it, then sync again.` });
      out.outcomes.push({ item: "", agent, scope, layer: "config", before: "unchanged", after: "unchanged", state: "failed", reason_code: "override_failed", file: path });
    }
  };
  // An "on" entry shows a skill the user settings turn off, so it reports the opposite direction.
  const report = (file: string, agent: string, before: string[], after: string[], scope: string, on: (e: string) => boolean = () => false, kind = "skill") => {
    const way = (e: string, b: string, x: string) => (on(e) ? [x, b] : [b, x]);
    for (const e of after.filter((x) => !before.includes(x))) {
      const [b, x] = way(e, "shown", "hidden");
      out.changed.push({ operation: "override", item: `${kind}:${folderOf(e)}`, summary: on(e) ? `Set ${e} on in ${file}` : `Set ${e} in ${file}` });
      out.outcomes.push({ item: `${kind}:${folderOf(e)}`, agent, scope, layer: "config", before: b!, after: x!, state: "applied", file });
    }
    for (const e of before.filter((x) => !after.includes(x))) {
      const [b, x] = way(e, "hidden", "shown");
      out.changed.push({ operation: "unoverride", item: `${kind}:${folderOf(e)}`, summary: `Removed ${e} from ${file}` });
      out.outcomes.push({ item: `${kind}:${folderOf(e)}`, agent, scope, layer: "config", before: b!, after: x!, state: "applied", file });
    }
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
      out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errCode(e)}); fix it, then sync again.` });
    }
  }

  try {
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      if (a.kind === "plugin") {
        if (blocked.some((w) => inside(w, a.file))) continue;
        try {
          await (a.checkout ? applyPluginCheckout : applyPluginUser)(a, state, out);
        } catch (e) {
          fail(a.file, e, a.agent, a.scope);
        }
        continue;
      }
      if (a.kind === "json") {
        if (blocked.some((w) => inside(w, a.file))) continue;
        try {
          if (a.lost) {
            const { owned, on, ...lost } = a.lost;
            adoptOverlay(state, a.file, lost);
            writeOwned(state, a.file, a.key, owned, on);
          }
          const edit = editJson(a, state);
          await editFile(a.file, edit.transform, a.overlay ? { overlay: overlayWriter(state, a.file, a.overlay) } : {});
          writeOwned(state, a.file, a.key, edit.owned, edit.on);
          writeOwned(state, a.file, handKey(a.key), edit.kept, []);
          if (!ownsAny(state, a.file)) delete state.keys[`exclude:${a.file}`];
          const before = edit.was.filter((e) => !edit.flipped.includes(e));
          report(a.file, a.agent, before, edit.owned, a.scope, (e) => (edit.owned.includes(e) ? a.on?.includes(e) ?? false : edit.prior[e] === "on"), a.item);
          if (edit.hand.length) {
            out.needsYou.push({
              reason_code: "hand_edited",
              action: `${a.file} no longer has ${edit.hand.join(", ")} as ${NAME} wrote it; ${NAME} left it. Restore the entry or change the policy, then sync again.`,
            });
          }
          out.needsYou.push(...conflicts(a.file, edit.wrong));
          if (edit.left.length) {
            out.needsYou.push({ reason_code: "hand_override_left", action: `${a.file} still has ${edit.left.join(", ")} by hand, but the policy no longer asks for it; remove it by hand from ${a.file}.` });
          }
        } catch (e) {
          fail(a.file, e, a.agent, a.scope);
        }
        continue;
      }
      try {
        const edit = editCodex(a, state);
        await editFile(a.file, edit.transform);
        out.needsYou.push(...codexAsks(a, edit));
        if (edit.handEdited) continue;
        writeOwned(state, a.file, PART, edit.owned);
        writeOwned(state, a.file, HAND, edit.hand);
        const hashKey = `codex:${a.file}:${PART}`;
        if (edit.owned.length) state.hashes[hashKey] = codexPartHash(skillsConfigBody(edit.owned));
        else delete state.hashes[hashKey];
        report(a.file, "codex", edit.was, edit.owned, a.scopeId);
        for (const p of edit.kept.filter((x) => !edit.wasKept.includes(x))) {
          out.unchanged.push({ items: [`skill:${folderOf(p)}`], reason_code: "hand_override", reason: `${p} is already disabled by hand in ${a.file}` });
        }
      } catch (e) {
        if (e instanceof CodexRegionError) out.needsYou.push(regionAsk(a, e));
        else fail(a.file, e, "codex", a.scopeId);
      }
    }
  } finally {
    for (const x of excludes) {
      if (blocked.some((w) => x.worktrees.includes(w))) continue;
      try {
        await writeExclude(x, state);
      } catch (e) {
        out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errCode(e)}); fix it, then sync again.` });
      }
    }
    const blockedStore = saveState(state);
    if (blockedStore) out.needsYou.push(blockedStore);
  }
  return out;
}

export type Val = boolean | null;
export interface Prior {
  value: Val;
  wrote: boolean;
  entry?: unknown;
}

export const PLUGIN_KEY: Record<PluginAction["lever"], string> = { "json-map": "enabledPlugins", "codex-plugins": PLUGINS_PART, "pi-packages": "packages" };
const PI_FILTERS = ["extensions", "skills", "prompts", "themes"] as const;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bool = (v: unknown): Val => (typeof v === "boolean" ? v : null);
const onOff = (v: Val) => (v === true ? "enabled" : v === false ? "disabled" : "observed");
const piOff = (source: string) => ({ source, autoload: false, extensions: ["!**"], skills: ["!**"], prompts: ["!**"], themes: ["!**"] });
const isPiOff = (e: unknown, source: string) =>
  isObj(e) && e.source === source && e.autoload === false && PI_FILTERS.every((k) => Array.isArray(e[k]) && (e[k] as unknown[]).length === 1 && (e[k] as unknown[])[0] === "!**");
const piSource = (e: unknown) => (typeof e === "string" ? e : isObj(e) && typeof e.source === "string" ? e.source : null);
const piEnabled = (e: unknown) => !(isObj(e) && PI_FILTERS.every((k) => Array.isArray(e[k]) && (e[k] as unknown[]).length === 0));
const piObject = (e: unknown): Record<string, unknown> => (isObj(e) ? { ...e } : { source: e });

const priorKey = (agent: string, id: string) => `pluginprior:${agent}:${id}`;
export function readPrior(state: State, agent: string, id: string): Prior | null {
  try {
    const v = JSON.parse(state.keys[priorKey(agent, id)] ?? "null") as unknown;
    return isObj(v) && typeof v.wrote === "boolean" ? (v as unknown as Prior) : null;
  } catch {
    return null;
  }
}

const wroteKey = (file: string) => `pluginwrote:${file}`;
// The value enplace last wrote for each plugin entry it owns in a checkout file.
export function readWrote(state: State, file: string): Record<string, boolean> {
  try {
    const v = JSON.parse(state.keys[wroteKey(file)] ?? "{}") as unknown;
    return isObj(v) ? (v as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

// A plugin's on/off value as the file text has it, or undefined when the file cannot be read.
export function pluginValue(lever: PluginAction["lever"], text: string, id: string, checkout: boolean): Val | undefined {
  try {
    if (!checkout || lever === "codex-plugins") return userDoc(lever, text).get(id).value;
    const doc = objectDoc(text).doc;
    if (lever === "json-map") return bool(isObj(doc.enabledPlugins) ? doc.enabledPlugins[id] : undefined);
    const entry = (Array.isArray(doc.packages) ? doc.packages : []).find((e) => piSource(e) === id);
    return entry === undefined ? null : !isPiOff(entry, id);
  } catch {
    return undefined;
  }
}

function objectDoc(cur: string | null): { base: string; doc: Record<string, unknown> } {
  const base = cur !== null && cur.trim() !== "" ? cur : "{}\n";
  const doc: unknown = JSON.parse(base);
  if (!isObj(doc)) throw new Error("not a JSON object");
  return { base, doc };
}

// The file text with `key` set to `next`, or null when that leaves an empty object in a file enplace may remove.
function withMember(cur: string | null, base: string, doc: Record<string, unknown>, key: string, next: unknown, mayRemove: boolean): string | null | undefined {
  if (next === undefined && Object.keys(doc).every((k) => k === key)) return cur === null ? undefined : mayRemove ? null : setMember(base, key, undefined);
  return setMember(base, key, next);
}

const pluginItem = (a: PluginAction, id: string) => a.items[id] ?? a.want.find((w) => w.id === id)?.item ?? `plugin:${id.split("@")[0]}`;

function reportPlugin(out: OverrideResult, a: PluginAction, id: string, before: Val, after: Val) {
  if (before === after) return;
  const item = pluginItem(a, id);
  out.changed.push({
    operation: after === null ? "plugin_clear" : after ? "plugin_on" : "plugin_off", item,
    summary: after === null ? `Removed ${NAME}'s ${id} setting from ${a.file}` : `Turned ${after ? "on" : "off"} ${id} in ${a.file}`,
  });
  out.outcomes.push({ item, agent: a.agent, scope: a.scope, layer: "config", before: onOff(before), after: onOff(after), state: "applied", file: a.file });
}

interface PluginEdit {
  transform: (cur: string | null) => string | null | undefined;
  owned: string[];
  keep: string[];
  wanted: Map<string, PluginWant>;
  hashKey: string;
  // set by transform
  before: Map<string, Val>;
  mine: PluginWant[];
  hand: PluginWant[];
  placed: PluginWant[];
  handEdited: boolean;
}

// The one place that decides what a sync does with a checkout plugin file. Sync writes what transform returns, and status compares it with the file.
async function editPlugin(a: PluginAction, state: State): Promise<PluginEdit> {
  const key = PLUGIN_KEY[a.lever];
  const owned = readOwned(state, a.file, key);
  const keep = a.keep.filter((id) => owned.includes(id));
  const wanted = new Map(a.want.map((w) => [w.id, w]));
  const hashKey = `codex:${a.file}:${PLUGINS_PART}`;
  // Under an overlay an entry the repo's version has is the repo's: enplace may change it, and undo copies it back.
  const baseText = a.overlay ? await blobText(a.overlay.worktree, a.overlay.base) : null;
  if (a.overlay && baseText === null) throw new Error(`could not read the repo's version of ${a.file}`);
  const edit: PluginEdit = { transform: () => undefined, owned, keep, wanted, hashKey, before: new Map(), mine: [], hand: [], placed: [], handEdited: false };
  edit.transform = (cur) => {
    // codex entries enplace sets in place, outside its region
    const mine: PluginWant[] = (edit.mine = []);
    const hand: PluginWant[] = (edit.hand = []);
    const placed: PluginWant[] = (edit.placed = []);
    // An entry the file already had, and enplace did not write, stays the user's.
    const claim = (present: boolean, w: PluginWant, equal: boolean, repos = false) => {
      if (owned.includes(w.id) || !present || repos) mine.push(w);
      else if (!equal) hand.push(w);
    };
    if (a.lever === "codex-plugins") {
      let raw = cur ?? "";
      const part = readCodexRegion(raw)[PLUGINS_PART];
      const inPart = part === undefined ? {} : readCodexPlugins(part);
      const all = readCodexPlugins(raw);
      const baseDoc = baseText === null ? {} : readCodexPlugins(baseText);
      const repos = (id: string) => id in baseDoc && !(id in inPart);
      edit.before = new Map(owned.map((id) => [id, bool((a.overlay ? all : inPart)[id]?.enabled)]));
      for (const w of a.want) {
        const outside = w.id in all && !(w.id in inPart);
        if (!outside) mine.push(w);
        else if (repos(w.id)) placed.push(w);
        else if (bool(all[w.id]!.enabled) !== w.on) hand.push(w);
      }
      for (const id of owned) if (!wanted.has(id) && !keep.includes(id) && repos(id)) raw = setCodexPluginEnabled(raw, id, bool(baseDoc[id]!.enabled));
      for (const w of placed) raw = setCodexPluginEnabled(raw, w.id, w.on);
      const body = pluginsBody(mine);
      const stamp = state.hashes[hashKey];
      if (part !== undefined && codexPartHash(part) !== stamp && codexRawPartHash(part) !== stamp) {
        if (codexPartHash(part) !== codexPartHash(body)) edit.handEdited = true;
        return undefined;
      }
      const next = replaceCodexPart(raw, PLUGINS_PART, body);
      if (next === (cur ?? "")) return undefined;
      return next.trim() === "" && cur !== null && !a.overlay ? null : next;
    }
    const { base, doc } = objectDoc(cur);
    const baseDoc = baseText === null ? {} : objectDoc(baseText).doc;
    const mayRemove = !a.overlay && (owned.length > 0 || cur === null);
    if (a.lever === "json-map") {
      const had = doc[key];
      if (had !== undefined && !isObj(had)) throw new Error(`${key} is not an object`);
      const map: Record<string, unknown> = { ...(had ?? {}) };
      const repoMap = isObj(baseDoc[key]) ? (baseDoc[key] as Record<string, unknown>) : {};
      edit.before = new Map(owned.map((id) => [id, bool(map[id])]));
      for (const id of owned) {
        if (wanted.has(id) || keep.includes(id)) continue;
        if (id in repoMap) map[id] = repoMap[id];
        else delete map[id];
      }
      for (const w of a.want) claim(w.id in map, w, map[w.id] === w.on, w.id in repoMap);
      for (const w of mine) map[w.id] = w.on;
      if (JSON.stringify(had ?? {}) === JSON.stringify(map)) return undefined;
      return withMember(cur, base, doc, key, Object.keys(map).length ? map : undefined, mayRemove);
    }
    const had = doc[key];
    if (had !== undefined && !Array.isArray(had)) throw new Error(`${key} is not an array`);
    let list: unknown[] = [...((had as unknown[] | undefined) ?? [])];
    const repoList = Array.isArray(baseDoc[key]) ? (baseDoc[key] as unknown[]) : [];
    const repoEntry = (id: string) => repoList.find((e) => piSource(e) === id);
    edit.before = new Map(owned.map((id) => {
      const e = list.find((x) => piSource(x) === id);
      return [id, e === undefined ? null : a.overlay ? !isPiOff(e, id) : false];
    }));
    list = list.flatMap((e) => {
      const id = piSource(e) ?? "";
      if (!owned.includes(id) || wanted.has(id) || keep.includes(id)) return [e];
      const repo = repoEntry(id);
      return repo === undefined ? [] : [repo];
    });
    for (const w of a.want) {
      const i = list.findIndex((e) => piSource(e) === w.id);
      const off = i >= 0 && isPiOff(list[i], w.id);
      claim(i >= 0, w, off, repoEntry(w.id) !== undefined);
      if (!mine.includes(w) || off) continue;
      if (i >= 0) list[i] = piOff(w.id);
      else list.push(piOff(w.id));
    }
    if (JSON.stringify(had ?? []) === JSON.stringify(list)) return undefined;
    return withMember(cur, base, doc, key, list.length ? list : undefined, mayRemove);
  };
  return edit;
}

const pluginAsks = (a: PluginAction, edit: PluginEdit): NeedsYou[] =>
  edit.handEdited
    ? [{
      reason_code: "hand_edited", agent: a.agent, scope: a.scope,
      action: `${a.file} has hand edits inside the ${NAME} region (${PLUGINS_PART}). Delete that part to let ${NAME} rewrite it, then sync again.`,
    }]
    : edit.hand.length
      ? [{
        reason_code: "hand_edited", agent: a.agent, scope: a.scope,
        action: `${a.file} already sets ${edit.hand.map((w) => w.item).join(", ")} by hand, so ${NAME} left it. Remove that entry or change the policy, then sync again.`,
      }]
      : [];

// Status asks the file what a sync would do to it: whether that writes the file or changes what enplace records about it, and what it asks the user.
export async function inspectPlugin(a: PluginAction, state: State, text: string | null): Promise<{ pending: boolean; writes: boolean; needsYou: NeedsYou[] }> {
  // A user-scope file has no region of enplace's, so userDoc decides it and no checkout overlay is in play.
  if (!a.checkout) {
    try {
      const edit = editPluginUser(a, state, text);
      // Every prior is a write of what enplace records, because editPluginUser skips the ones already recorded.
      return { pending: edit.text !== undefined || edit.priors.size > 0, writes: edit.text !== undefined, needsYou: [] };
    } catch {
      return { pending: true, writes: true, needsYou: [] };
    }
  }
  try {
    const edit = await editPlugin(a, state);
    const next = edit.transform(text);
    const now = [...edit.mine, ...edit.placed].map((w) => w.id);
    return { pending: !edit.handEdited && (next !== undefined || differs([...now, ...edit.keep], edit.owned)), writes: next !== undefined, needsYou: pluginAsks(a, edit) };
  } catch {
    return { pending: true, writes: true, needsYou: [] };
  }
}

async function applyPluginCheckout(a: PluginAction, state: State, out: OverrideResult) {
  const edit = await editPlugin(a, state);
  const { owned, keep, wanted, hashKey } = edit;
  const key = PLUGIN_KEY[a.lever];
  await editFile(a.file, edit.transform, a.overlay ? { overlay: overlayWriter(state, a.file, a.overlay) } : {});
  const { mine, placed } = edit;
  const asks = pluginAsks(a, edit);
  if (edit.handEdited) {
    out.needsYou.push(...asks);
    return;
  }
  const region = mine.map((w) => w.id);
  const now = [...region, ...placed.map((w) => w.id)];
  writeOwned(state, a.file, key, [...now, ...keep]);
  const prev = readWrote(state, a.file);
  const wrote = Object.fromEntries([...keep.filter((id) => id in prev).map((id) => [id, prev[id]!]), ...[...mine, ...placed].map((w) => [w.id, w.on])]);
  if (Object.keys(wrote).length) state.keys[wroteKey(a.file)] = JSON.stringify(wrote);
  else delete state.keys[wroteKey(a.file)];
  if (a.lever === "codex-plugins") {
    if (region.length) state.hashes[hashKey] = codexPartHash(pluginsBody(mine));
    else delete state.hashes[hashKey];
  }
  if (!ownsAny(state, a.file)) delete state.keys[`exclude:${a.file}`];
  for (const id of [...new Set([...owned, ...now])].filter((id) => !keep.includes(id)).sort()) {
    reportPlugin(out, a, id, owned.includes(id) ? edit.before.get(id) ?? null : null, now.includes(id) ? wanted.get(id)!.on : null);
  }
  out.needsYou.push(...asks);
}

interface UserDoc {
  get(id: string): { present: boolean; value: Val; entry?: unknown };
  turn(id: string, on: boolean, prior: Prior | null): void;
  restore(id: string, prior: Prior): void;
  text(): string | undefined;
}

function userDoc(lever: PluginAction["lever"], cur: string | null): UserDoc {
  let text = cur ?? "";
  let dirty = false;
  const set = (next: string) => {
    dirty ||= next !== text;
    text = next;
  };
  const done = () => (dirty ? text : undefined);
  if (lever === "codex-plugins") {
    return {
      get: (id) => {
        const t = readCodexPlugins(text)[id];
        return { present: t !== undefined, value: bool(t?.enabled) };
      },
      turn: (id, on) => set(setCodexPluginEnabled(text, id, on)),
      restore: (id, prior) => set(setCodexPluginEnabled(text, id, prior.value)),
      text: done,
    };
  }
  const { base, doc } = objectDoc(cur);
  text = base;
  if (lever === "json-map") {
    const value = (id: string) => (isObj(doc.enabledPlugins) ? doc.enabledPlugins[id] : undefined);
    const put = (id: string, v: Val) => {
      set(setPath(text, ["enabledPlugins", id], v ?? undefined));
      Object.assign(doc, JSON.parse(text));
    };
    return { get: (id) => ({ present: true, value: bool(value(id)) }), turn: put, restore: (id, prior) => put(id, prior.value), text: done };
  }
  const packages = (): unknown[] => (Array.isArray(doc.packages) ? doc.packages : []);
  const replace = (id: string, entry: unknown) => {
    const list = packages().map((e) => (piSource(e) === id ? entry : e));
    doc.packages = list;
    set(setMember(text, "packages", list));
  };
  const stripped = (e: unknown) => {
    const o = piObject(e);
    for (const k of PI_FILTERS) delete o[k];
    return Object.keys(o).length === 1 ? o.source : o;
  };
  return {
    get: (id) => {
      const entry = packages().find((e) => piSource(e) === id);
      return { present: entry !== undefined, value: entry === undefined ? null : piEnabled(entry), entry };
    },
    turn: (id, on, prior) => {
      const entry = packages().find((e) => piSource(e) === id);
      if (!on) replace(id, { ...piObject(entry), extensions: [], skills: [], prompts: [], themes: [] });
      else replace(id, prior?.entry !== undefined && piEnabled(prior.entry) ? prior.entry : stripped(entry));
    },
    restore: (id, prior) => replace(id, prior.entry ?? id),
    text: done,
  };
}

interface UserEdit {
  // what sync writes, undefined for no write
  text: string | undefined;
  // what enplace records about each id afterwards: a prior, or null to forget it
  priors: Map<string, Prior | null>;
  events: [string, Val, Val][];
  notes: Unchanged[];
}

// The one place that decides what a sync does with a user-scope plugin file. Sync writes `text` and records `priors`; status reads the same answer without writing.
function editPluginUser(a: PluginAction, state: State, cur: string | null): UserEdit {
  const label = agentLabel(a.agent);
  const priors = new Map<string, Prior | null>();
  const events: [string, Val, Val][] = [];
  const notes: Unchanged[] = [];
  const doc = userDoc(a.lever, cur);
  for (const w of a.want) {
    const now = doc.get(w.id);
    if (!now.present) {
      notes.push({ items: [w.item], reason_code: "not_installed_here", reason: `${w.item} is not in ${a.file}, so ${NAME} left ${label} as it is on this device` });
      continue;
    }
    const prior = readPrior(state, a.agent, w.id);
    if (now.value !== w.on) {
      doc.turn(w.id, w.on, prior);
      events.push([w.id, prior ? prior.wrote : null, w.on]);
    } else if (prior?.wrote === w.on) continue;
    priors.set(w.id, { ...(prior ?? { value: now.value, ...(now.entry !== undefined ? { entry: now.entry } : {}) }), wrote: w.on });
  }
  for (const r of a.restore) {
    const prior = readPrior(state, a.agent, r.id);
    if (!prior) continue;
    priors.set(r.id, null);
    const now = doc.get(r.id);
    if (!now.present || prior.value === prior.wrote) continue;
    if (now.value === prior.wrote) {
      doc.restore(r.id, prior);
      events.push([r.id, prior.wrote, null]);
    } else {
      notes.push({ items: [r.item], reason_code: "hand_override", reason: `${r.item} was changed in ${label} after ${NAME} set it, so ${NAME} left it as it is in ${a.file}` });
    }
  }
  for (const id of a.drop) priors.set(id, null);
  return { text: doc.text(), priors, events, notes };
}

async function applyPluginUser(a: PluginAction, state: State, out: OverrideResult) {
  let edit: UserEdit = { text: undefined, priors: new Map(), events: [], notes: [] };
  await editFile(a.file, (cur) => (edit = editPluginUser(a, state, cur)).text);
  for (const [id, p] of edit.priors) {
    if (p) state.keys[priorKey(a.agent, id)] = JSON.stringify(p);
    else delete state.keys[priorKey(a.agent, id)];
  }
  for (const [id, before, after] of edit.events) reportPlugin(out, a, id, before, after);
  out.unchanged.push(...edit.notes);
}
