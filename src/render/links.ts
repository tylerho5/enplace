import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { safeMessage } from "../agents/mcpserver.js";
import { activeAgents, loadRegistry, projectTrusted, type AgentDef, type Env, type ManualOnlyMarker } from "../agents/registry.js";
import { expandHome, listLibrary, type Checkout, type Device } from "../device.js";
import { mergeExclude } from "../gitexclude.js";
import { replaceFile, trackedStatus } from "../fsedit.js";
import { NAME } from "../name.js";
import { agentLabel, OUTSIDE_SCOPE, UNDISCOVERED_SCOPE, type Change, type NeedsYou, type Unchanged } from "../output.js";
import { effective, explain, namedElsewhere, repoChoice, sourceMode, sourceReaches, sourcesOf, UNDISCOVERED } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
import { sourceRoot } from "../sources/cache.js";
import { sourceCatalog } from "../sources/catalog.js";
import { saveState, type State } from "../state.js";
import { gitPath, trackedPaths } from "../worktrees.js";
import type { RenderOutcome } from "./outcome.js";
import { pluginSkills, pluginStates, type PluginState, type PluginStates, type SkillPlugin } from "./plugin-state.js";

export interface RenderScope {
  scope: "all" | "here";
  checkouts: Checkout[];
}

export interface LinkAction {
  kind: "link";
  skill: string;
  target: string;
  path: string;
  agents: string[];
  scope: string;
  // linked at the agent's user scope because a checkout shares its skill folder with other agents
  fallback?: true;
}

export interface UnlinkAction {
  kind: "unlink";
  skill: string;
  path: string;
  target: string;
}

export interface ExcludeAction {
  kind: "exclude";
  file: string;
  worktrees: string[];
  paths: string[];
}

export async function excludeAction(co: Checkout, paths: string[]): Promise<ExcludeAction> {
  co.excludeFile ??= await gitPath(co.path, "info/exclude");
  return { kind: "exclude", file: co.excludeFile, worktrees: co.worktrees, paths };
}

export type Action = LinkAction | UnlinkAction | ExcludeAction;

export interface LinkPlan {
  actions: Action[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
  // public paths that became tracked by git: ownership is dropped and the entry is left as it is
  release: string[];
}

export interface LinkResult {
  changed: Change[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
  outcomes: RenderOutcome[];
}

export type LinkCreator = (target: string, path: string, type: "dir" | "junction") => Promise<void>;

export interface LinkOptions {
  platform?: NodeJS.Platform;
  creator?: LinkCreator;
  rename?: (from: string, to: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
  prefer?: "symlink" | "junction";
}

export interface LinkOutcome {
  kind: "symlink" | "junction" | "failed";
  leftovers: string[];
}

export function realish(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(realish(parent), basename(p));
  }
}

// The key render uses for a link at p: its parent resolved, the link itself not followed.
export const linkKey = (p: string) => join(realish(dirname(p)), basename(p));

// Paths enplace linked once and then released because git tracks them. Remembered so a later rule that
// excludes the item is reported instead of silently ignored, and dropped once git stops tracking the path.
const RELEASED = "released:";
export const releasedAt = (state: State): string[] =>
  Object.keys(state.keys).filter((k) => k.startsWith(RELEASED)).map((k) => k.slice(RELEASED.length)).sort();
export const setReleased = (state: State, p: string): void => {
  state.keys[RELEASED + p] = "1";
};
// User-scope links placed as the fallback, which the lever's user settings turn off.
const FALLBACK = "fallback:";
export const fallbackLinks = (state: State): string[] =>
  Object.keys(state.keys).filter((k) => k.startsWith(FALLBACK)).map((k) => k.slice(FALLBACK.length)).sort();

// Why the lever's user settings cannot take an "off", or null when they can. Without the "off" a fallback link shows everywhere.
async function userLeverBlock(file: string, key: string): Promise<string | null> {
  const tracked = await trackedStatus(file);
  if (tracked !== "untracked") return tracked === "tracked" ? "is tracked by git" : "could not be checked against git";
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : `could not be read (${errCode(e)})`;
  }
  if (!text.trim()) return null;
  try {
    const doc: unknown = JSON.parse(text);
    const v = typeof doc === "object" && doc !== null && !Array.isArray(doc) ? (doc as Record<string, unknown>)[key] : null;
    return v === undefined || (typeof v === "object" && v !== null && !Array.isArray(v)) ? null : `has no ${key} object`;
  } catch {
    return "is not valid JSON";
  }
}

export const clearReleased = (state: State, p: string): void => {
  delete state.keys[RELEASED + p];
};

export const inside = (dir: string, p: string) => {
  if (!isAbsolute(p)) return false;
  const rel = relative(dir, p);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
// Resolves worktrees once; a lookup walks p's parents, so placing every owned path costs no path.relative per worktree.
export function worktreeLookup(worktrees: string[]): (p: string) => string | undefined {
  const key = (d: string) => (sep === "\\" ? d.toLowerCase() : d);
  const byKey = new Map<string, string>();
  for (const w of [...worktrees].sort((a, b) => b.length - a.length)) {
    const k = key(resolve(w));
    if (!byKey.has(k)) byKey.set(k, w);
  }
  return (p) => {
    if (!isAbsolute(p)) return undefined;
    for (let d = resolve(p); dirname(d) !== d; ) {
      d = dirname(d);
      const hit = byKey.get(key(d));
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
}
const posixRel = (dir: string, p: string) => relative(dir, p).split(sep).join("/");
const andList = (xs: string[]) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

export function yamlGet(text: string, dotted: string): string | undefined {
  const keys = dotted.split(".");
  const indents: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\s*)([^\s#:][^:]*?)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const ind = m[1]!.length;
    while (indents.length && ind <= indents[indents.length - 1]!) indents.pop();
    if (m[2] !== keys[indents.length]) continue;
    if (indents.length === keys.length - 1) return m[3]!.replace(/\s+#.*$/, "").replace(/^(["'])(.*)\1$/, "$2");
    indents.push(ind);
  }
  return undefined;
}

function hasMarker(dir: string, m: ManualOnlyMarker): boolean {
  const read = (f: string) => {
    try {
      return readFileSync(join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  if (m.kind === "yaml") return yamlGet(read(m.file), m.key) === m.value;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(read("SKILL.md"));
  return fm !== null && yamlGet(fm[1]!, m.key) === m.value;
}

// The skill folders a checkout ships itself in one root: real folders holding SKILL.md, not enplace's links.
export function repoSkillFolders(root: string): string[] {
  try {
    return readdirSync(root).filter((n) => lstatSync(join(root, n)).isDirectory() && existsSync(join(root, n, "SKILL.md"))).sort();
  } catch {
    return [];
  }
}

// The skills a repo's worktrees ship in the project roots this agent reads.
export const shippedSkills = (def: AgentDef, worktrees: string[]): string[] =>
  [...new Set(worktrees.flatMap((w) => def.skillRoots.project.flatMap((r) => repoSkillFolders(join(w, r.path)))))];

const markerAction = (dir: string, m: ManualOnlyMarker) =>
  m.kind === "yaml"
    ? `Set ${m.key}: ${m.value} in ${join(dir, m.file)}.`
    : `Add "${m.key}: ${m.value}" to the frontmatter of ${join(dir, "SKILL.md")}.`;

export async function planLinks(
  policy: Policy, device: Device, { scope, checkouts }: RenderScope, state: State, env: Env = process.env,
  plugins: PluginStates = pluginStates(policy, device, state, env),
): Promise<LinkPlan> {
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const library = listLibrary(device.repo);
  const plan: LinkPlan = { actions: [], needsYou: [], unchanged: [], release: [] };
  const desired = new Map<string, LinkAction>();
  const reported = new Set<string>();
  const needs = (key: string, n: NeedsYou) => {
    if (!reported.has(key)) plan.needsYou.push(n), reported.add(key);
  };
  const catalog = sourceCatalog(policy);
  const { inventory } = plugins;
  // The library copy counts only when the skill's own entry reaches the cell; a source never grants library folders.
  const libraryRules: Policy = Object.keys(policy.sources).length === 0 ? policy : {
    ...policy,
    sources: Object.fromEntries(Object.entries(policy.sources).map(([k, d]) => [k, { ...d, skills: [] }])),
  };
  const known = new Set([...library.keys(), ...Object.values(catalog).flatMap((c) => [...c.skills.keys()])]);
  const namesAt = new Map<string, string[]>();
  const visibleFor = (a: string, repo: string | null): string[] => {
    const key = `${a}\0${repo}`;
    let out = namesAt.get(key);
    if (!out) {
      const native = (s: string) => sourcesOf(policy, s).some((x) => sourceMode(policy, x, a) === "native");
      out = [...new Set([...effective(policy, a, repo).skills, ...known])]
        .filter((s) => !native(s) && explain(policy, `skill:${s}`, a, repo).visible).sort();
      namesAt.set(key, out);
    }
    return out;
  };
  // A plugin that is on delivers its own copy of a skill, and enplace cannot hide one skill of a plugin, so the link gives way.
  const onAt = new Map<string | null, PluginState>();
  const deliveredAt = new Map<string, Map<string, SkillPlugin[]>>();
  const delivered = (a: string, repo: string | null): Map<string, SkillPlugin[]> => {
    const at = onAt.has(repo) ? repo : null;
    const key = `${a}\0${at}`;
    let out = deliveredAt.get(key);
    if (!out) {
      out = pluginSkills(inventory, a, onAt.get(at)?.[a]);
      deliveredAt.set(key, out);
    }
    return out;
  };
  const linkedAt = new Map<string, string[]>();
  // Skills a checkout of the repo ships in a root the agent reads.
  const shipsAt = new Map<string, Set<string>>();
  const ships = (a: string, repo: string): Set<string> => {
    const key = `${a}\0${repo}`;
    if (!shipsAt.has(key)) shipsAt.set(key, new Set(shippedSkills(registry[a]!, checkouts.filter((c) => c.identity === repo).flatMap((c) => c.worktrees))));
    return shipsAt.get(key)!;
  };
  // Where the agent uses the repo's own copy, it gets no link of yours. An agent with a skill lever is left out: its
  // lever is keyed by name and would hide the repo's copy too, so planOverrides reports that cell instead.
  const subscribed = (a: string, repo: string | null, s: string) =>
    repo !== null && !registry[a]!.skillHide && repoChoice(policy, `skill:${s}`, a, repo, ships(a, repo).has(s)) === "subscribe";
  const skillsFor = (a: string, repo: string | null): string[] => {
    const key = `${a}\0${repo}`;
    let out = linkedAt.get(key);
    if (!out) {
      const plugins = delivered(a, repo);
      out = visibleFor(a, repo).filter((s) => !plugins.has(s) && !subscribed(a, repo, s) && !policy.repoOnly?.includes(`skill:${s}`));
      linkedAt.set(key, out);
    }
    return out;
  };
  const providersOf = (skill: string, a: string, repo: string | null) => {
    const out: { id: string; label: string; target: string }[] = [];
    const lib = library.get(skill);
    if (lib && explain(libraryRules, `skill:${skill}`, a, repo).visible) out.push({ id: "library", label: "the library", target: lib });
    for (const [x, c] of Object.entries(catalog)) {
      const dir = c.skills.get(skill);
      if (dir && sourceMode(policy, x, a) === "flat" && sourceReaches(policy, x, skill, a, repo)) {
        out.push({ id: `source:${x}`, label: `source:${x}`, target: realish(dir) });
      }
    }
    return out;
  };
  onAt.set(null, await plugins.at(null));
  for (const co of checkouts) {
    if (co.identity === null) continue;
    const at = structuredClone(await plugins.at(co));
    const prev = onAt.get(co.identity);
    if (!prev) onAt.set(co.identity, at);
    else for (const [a, ids] of Object.entries(at)) for (const [id, v] of ids) prev[a] = (prev[a] ?? new Map()).set(id, v);
  }
  const userSkills = Object.fromEntries(agents.map((a) => [a, skillsFor(a, null)]));
  // a checkout repeats nothing user scope already reported
  const plugSaid = new Set<string>();
  for (const repo of [...onAt.keys()]) {
    const scopeId = repo === null ? "user" : `repo:${repo}`;
    const where = repo === null ? "" : ` in ${repo}`;
    const flag = repo === null ? "" : ` --repo ${repo}`;
    for (const a of agents) {
      for (const [skill, by] of delivered(a, repo)) {
        const labels = andList(by.map((b) => b.label));
        const keys = by.map((b) => b.key).sort().join("\0");
        const suggest = (by.find((b) => b.label.startsWith("plugin:")) ?? by[0]!).label;
        const said = (kind: string) => {
          const key = `${kind}\0${a}\0${skill}\0${keys}`;
          if (plugSaid.has(key)) return true;
          if (repo === null) plugSaid.add(key);
          return false;
        };
        if (by.length > 1 && !said("plugins")) {
          plan.needsYou.push({
            reason_code: "duplicate_plugins", agent: a, scope: scopeId,
            action: `skill:${skill} comes from both ${labels} for ${agentLabel(a)}${where}, and ${NAME} cannot turn off one skill of a plugin. Turn one off, for example ${NAME} deny ${suggest} --agent ${a}${flag}.`,
          });
        }
        if (!visibleFor(a, repo).includes(skill) || !providersOf(skill, a, repo).length || said("skipped")) continue;
        plan.unchanged.push({
          items: [`skill:${skill}`], reason_code: "duplicate_skipped",
          reason: `${labels} already ${by.length > 1 ? "give" : "gives"} ${agentLabel(a)} skill:${skill}${where}, so ${NAME} did not link its own copy. To use ${NAME}'s copy instead, run ${NAME} deny ${suggest} --agent ${a}${flag}`,
        });
      }
    }
  }

  for (const [x, c] of Object.entries(catalog)) {
    const inUse = agents.some((a) => sourceMode(policy, x, a) === "flat"
      && [null, ...checkouts.map((co) => co.identity)].some((r) => explain(policy, `source:${x}`, a, r).visible));
    if (!inUse) continue;
    if (c.tree === null) {
      needs(`source\0${x}\0unavailable`, { reason_code: "source_unavailable", action: `source:${x} is not fetched on this device yet; its skills were skipped. Sync again when online.` });
      continue;
    }
    for (const n of c.missingPicks) {
      needs(`source\0${x}\0pick\0${n}`, { reason_code: "source_pick_missing", action: `source:${x} pick names ${n} but the pinned tree has no such skill. Fix the pick or move the pin.` });
    }
    for (const n of c.duplicates) {
      needs(`source\0${x}\0dup\0${n}`, { reason_code: "source_skill_duplicate", action: `source:${x} has more than one folder named ${n}; none was linked. Narrow skills_path or pick.` });
    }
    for (const n of c.unsafe) {
      needs(`source\0${x}\0unsafe\0${n}`, { reason_code: "source_skill_unsafe", action: `source:${x} has a skill folder named ${JSON.stringify(n)} that is not a safe skill name; it was skipped.` });
    }
  }

  // A name visible at user scope but not in some checkout needs a per-checkout hide. An agent with a verified
  // lever keeps its user-scope placement and hides the copy there; one without a lever is demoted to the checkout.
  const placed = Object.fromEntries(agents.map((a) => [a, userSkills[a]!])) as Record<string, string[]>;
  // A reach gap is a standing fact about where the agent runs, not a task: it goes under Unchanged, so it neither
  // marks the sync unclean nor refuses a change command the way cannot_enforce does.
  const skillIds = (names: Iterable<string>) => [...names].sort().map((s) => `skill:${s}`);
  const gap = (agent: string, scope: string, names: Iterable<string>, reason: string) =>
    plan.unchanged.push({ items: skillIds(names), reason_code: "reach_gap", reason, agent, scope });
  for (const a of agents) {
    // --here moves no user-scope link, so one the repo's entry now excludes stays until a full sync. A lever hides it
    // there only while the skill is still on at user scope, or when the link is a fallback its user settings turn off.
    if (scope !== "all") {
      const roots = registry[a]!.skillRoots.user.map((r) => realish(expandHome(r.path)));
      const atUser = (paths: string[]) => paths.filter((p) => roots.includes(dirname(p))).map((p) => basename(p));
      const linked = new Set(atUser(Object.keys(state.links)));
      const hides = new Set(registry[a]!.skillHide ? [...userSkills[a]!, ...atUser(fallbackLinks(state))] : []);
      for (const co of checkouts) {
        const kept = [...linked].filter((s) => !visibleFor(a, co.identity).includes(s) && !hides.has(s));
        if (!kept.length) continue;
        gap(a, `repo:${co.identity ?? co.path}`, kept, `${agentLabel(a)} keeps ${skillIds(kept).join(", ")} in ${co.identity ?? co.path}, which their entries exclude, until a full ${NAME} sync: a --here sync does not move user-scope links`);
      }
    }
    if (registry[a]!.skillHide) {
      // The lever is written only in discovered checkouts, so a repo this device never scanned keeps the user link.
      const off = scope === "all" ? userSkills[a]!.filter((s) => !skillsFor(a, UNDISCOVERED).includes(s)) : [];
      if (off.length) {
        gap(a, UNDISCOVERED_SCOPE, off, `${agentLabel(a)} still loads ${skillIds(off).join(", ")} in a repo outside search_roots that their entries exclude, because ${NAME} turns them off only in the repos it discovers`);
      }
      continue;
    }
    const user = new Set(userSkills[a]);
    const hidden = new Set<string>();
    // Demotion is a user-scope change, so it needs every checkout this device knows: with --here, one repo's
    // deny would otherwise pull the link out everywhere. A full sync settles it.
    if (scope === "all") {
      for (const co of checkouts) {
        const here = new Set(skillsFor(a, co.identity));
        for (const s of user) if (!here.has(s)) hidden.add(s);
      }
    }
    if (hidden.size && !registry[a]!.skillRoots.project.length) {
      plan.needsYou.push({
        reason_code: "cannot_enforce", agent: a,
        action: `${a} has no per-checkout skill folder, so it cannot hide ${[...hidden].sort().join(", ")} in the repo their entries exclude. Give that repo back in the entries or link the skills there by hand.`,
      });
      continue;
    }
    if (hidden.size) {
      gap(a, OUTSIDE_SCOPE, hidden, `${agentLabel(a)} has no per-repo off switch for skills, so ${NAME} links ${skillIds(hidden).join(", ")} only into the discovered repos that turn them on; ${agentLabel(a)} does not load them in a folder outside git or a repo outside search_roots`);
    }
    placed[a] = userSkills[a]!.filter((s) => !hidden.has(s));
  }
  // The baseline is what the agent is left with in a repo no checkout covers, after the demotion above.
  if (scope === "all") {
    for (const a of agents) {
      const byPlugin = delivered(a, null);
      const only = (names: string[]) => names.filter((s) => !byPlugin.has(s));
      for (const { repo, items } of namedElsewhere(policy, checkouts.map((co) => co.identity), (r) => only(visibleFor(a, r)).filter((s) => !policy.repoOnly?.includes(`skill:${s}`)), only(placed[a]!))) {
        gap(a, `repo:${repo}`, items, `${agentLabel(a)} does not follow the entries of ${skillIds(items).join(", ")} in ${repo}, because this device has no checkout of it under search_roots and ${NAME} writes per-repo links and settings only in the checkouts it finds. If it is cloned here, add its folder to search_roots`);
      }
    }
  }

  const add = (root: string, skill: string, seers: string[], scopeId: string, repo: string | null, fallback = false) => {
    const providers = new Map(seers.flatMap((a) => providersOf(skill, a, repo)).map((p) => [p.id, p]));
    if (providers.size === 0) {
      // a skill whose only source is switched off is simply absent
      if (sourcesOf(policy, skill).length === 0) {
        needs(`missing\0${skill}`, { reason_code: "skill_missing", action: `Add ${skill} to the library at ${device.repo}.` });
      }
      return;
    }
    if (providers.size > 1) {
      const names = andList([...providers.values()].map((p) => p.label));
      needs(`clash\0${skill}`, {
        reason_code: "skill_clash",
        action: `skill:${skill} comes from ${names}; ${NAME} linked neither for ${[...seers].sort().join(", ")}. Narrow pick, deny one source for that agent, or retire the library copy.`,
      });
      return;
    }
    const target = [...providers.values()][0]!.target;
    const path = join(root, skill);
    const prev = desired.get(path);
    if (prev) prev.agents = [...new Set([...prev.agents, ...seers])].sort();
    else desired.set(path, { kind: "link", skill, target, path, agents: [...seers].sort(), scope: scopeId, ...(fallback ? { fallback: true as const } : {}) });
  };

  const soloUserRoot = (a: string): string | undefined => {
    const userRoots = (b: string) => registry[b]!.skillRoots.user.map((r) => realish(expandHome(r.path)));
    const others = new Set(agents.filter((b) => b !== a).flatMap(userRoots));
    return userRoots(a).find((p) => !others.has(p));
  };
  const leverBlock: Record<string, string | null> = {};
  for (const a of agents) {
    const lever = registry[a]!.skillHide;
    if (lever) leverBlock[a] = await userLeverBlock(expandHome(lever.user), lever.key);
  }

  const place = (scopeId: string, base: string | null, sets: Record<string, string[]>, atUser: Record<string, Set<string>>, repo: string | null) => {
    const rootsOf = (a: string) => {
      const def: AgentDef = registry[a]!;
      const roots = base === null ? def.skillRoots.user : def.skillRoots.project;
      return roots.map((r) => ({ kind: r.kind, rel: r.path, path: realish(base === null ? expandHome(r.path) : join(base, r.path)) }))
        .filter((r) => {
          if (base === null) return true;
          let isFile: boolean | undefined;
          try {
            isFile = statSync(r.path, { throwIfNoEntry: false })?.isFile();
          } catch (e) {
            needs(`unreadable-root\0${r.path}`, {
              reason_code: "skill_root_unreadable", scope: scopeId,
              action: `${NAME} could not read ${r.path} (${safeMessage(e)}), so it linked nothing there. If ${r.rel} is a link, recreate it from a normal shell (Windows refuses links made by a sandboxed process), then sync again.`,
            });
            return false;
          }
          if (!isFile) return true;
          needs(`file-root\0${r.path}`, {
            reason_code: "skill_root_not_folder", scope: scopeId,
            action: `${r.path} is a file where a skill folder belongs, so ${NAME} linked nothing there. If git tracks it as a symlink, it was checked out with core.symlinks off: run git config --global core.symlinks true, then git -C ${base} checkout -- ${r.rel}.`,
          });
          return false;
        });
    };
    const readers = new Map<string, Set<string>>();
    for (const a of agents) for (const r of rootsOf(a)) readers.set(r.path, (readers.get(r.path) ?? new Set()).add(a));
    const done = new Set<string>();
    for (const a of agents) {
      for (const root of rootsOf(a).filter((r) => r.kind === "family")) {
        for (const skill of sets[a]!) {
          if (done.has(`${root.path}\0${skill}`)) continue;
          done.add(`${root.path}\0${skill}`);
          const rd = [...readers.get(root.path)!];
          const seers = rd.filter((b) => sets[b]!.includes(skill));
          if (seers.length === rd.length) {
            add(root.path, skill, seers, scopeId, repo);
            continue;
          }
          // A reader that already links the skill at user scope does not need this copy, and the override
          // files below hide it from that reader, so the family folder can still serve the seers.
          if (seers.length > 0 && rd.every((b) => seers.includes(b) || atUser[b]?.has(skill))) {
            add(root.path, skill, seers, scopeId, repo);
            continue;
          }
          for (const b of seers) {
            const own = rootsOf(b).find((r) => r.kind === "specific" && [...readers.get(r.path)!].every((c) => seers.includes(c)));
            // An agent with a skill lever takes the copy at user scope; its user settings turn it off outside the checkouts that see it.
            // That is a user-scope placement, so only a full sync makes it.
            const lever = base !== null ? registry[b]!.skillHide : undefined;
            const solo = lever && leverBlock[b] === null ? soloUserRoot(b) : undefined;
            if (own) add(own.path, skill, [b], scopeId, repo);
            else if (solo) {
              if (scope === "all" && !desired.has(join(solo, skill))) add(solo, skill, [b], "user", repo, true);
            } else needs(`root\0${b}\0${skill}\0${scopeId}`, {
              reason_code: "no_agent_root", agent: b, scope: scopeId,
              action: `${skill} is visible to ${b} but not to every agent reading ${root.path}, and ${b} has no folder of its own there`
                + (lever && leverBlock[b] ? `; ${NAME} links it at user scope only when it can turn it off in ${expandHome(lever.user)}, which ${leverBlock[b]}` : "")
                + ". Change the entries so they agree.",
            });
          }
        }
      }
    }
  };

  // A partial sync plans no user-scope placement, so a checkout link that inheritance still covers keeps its
  // place there only while every agent reading its folder may see it in that checkout.
  const lookups = checkouts.map((co) => ({ co, worktreeOf: worktreeLookup(co.worktrees) }));
  const readersSee = (p: string, skill: string): boolean => {
    const root = realish(dirname(p));
    for (const { co, worktreeOf } of lookups) {
      const wt = worktreeOf(p);
      if (!wt) continue;
      const readers = agents.filter((a) => registry[a]!.skillRoots.project.some((r) => realish(join(wt, r.path)) === root));
      return readers.length > 0 && readers.every((a) => skillsFor(a, co.identity).includes(skill));
    }
    return false;
  };

  const covered: string[] = [];
  const held = new Set<string>();
  if (scope === "all") place("user", null, placed, {}, null);
  for (const co of checkouts) {
    const scopeId = `repo:${co.identity ?? co.path}`;
    const repoSkills = Object.fromEntries(agents.map((a) => [a, skillsFor(a, co.identity)])) as Record<string, string[]>;
    const sets = Object.fromEntries(agents.map((a) => {
      const user = new Set(userSkills[a]);
      const kept = new Set(placed[a]);
      return [a, repoSkills[a]!.filter((s) => !user.has(s) || !kept.has(s))];
    }));
    const atUser = Object.fromEntries(agents.map((a) => [a, new Set(repoSkills[a]!.filter((s) => placed[a]!.includes(s)))]));
    let checked = true;
    for (const wt of co.worktrees) {
      covered.push(wt);
      place(scopeId, wt, sets, atUser, co.identity);
      const here = [...desired.keys()].filter((p) => inside(wt, p));
      const owned = Object.keys(state.links).filter((p) => inside(wt, p));
      const released = releasedAt(state).filter((p) => inside(wt, p));
      const tracked = await trackedPaths(wt, [...new Set([...here, ...owned, ...released])]);
      if (!tracked) checked = false;
      for (const p of tracked ?? []) {
        if (released.includes(p)) continue;
        desired.delete(p);
        held.add(p);
        plan.release.push(p);
        // release ownership now: the path is part of the repo, not ours to rewrite, but remember it so a
        // later rule that excludes the item is still reported instead of silently ignored
        delete state.links[p];
        setReleased(state, p);
        plan.unchanged.push({
          items: [`skill:${basename(p)}`], reason_code: "tracked_path",
          reason: `${p} is tracked by git; ${NAME} released it and never writes tracked paths`,
        });
      }
      // A path enplace gave up on stays visible to whatever agent reads its folder. While the item's entry
      // excludes it there, that is an enforcement gap the user has to settle, not silence.
      for (const p of released) {
        if (!tracked) {
          held.add(p);
          continue;
        }
        if (!tracked.has(p)) {
          clearReleased(state, p);
          continue;
        }
        desired.delete(p);
        held.add(p);
        const skill = basename(p);
        const readers = agents.filter((a) => registry[a]!.skillRoots.project.some((r) => realish(join(wt, r.path)) === realish(dirname(p))));
        // An agent whose entry turns the repo's copy off hides it through its own lever (planOverrides); a subscribed or unmanaged copy is meant to stay.
        const lever = (a: string) => !!(registry[a]!.hideRepoCopy || registry[a]!.skillHide);
        const gap = (a: string) => !lever(a) && !!co.identity && repoChoice(policy, `skill:${skill}`, a, co.identity, true) === "disable";
        if (readers.some((a) => !visibleFor(a, co.identity).includes(skill) && gap(a))) {
          plan.needsYou.push({
            reason_code: "cannot_enforce", scope: scopeId,
            action: `${p} is tracked by git, so ${NAME} cannot remove it, but its entry excludes skill:${skill} in this checkout. Remove it from the repo or change the entry.`,
          });
        }
      }
    }
    for (const wt of co.worktrees) {
      const written = [...desired.values()].filter((l) => inside(wt, l.path));
      if (!written.length) continue;
      for (const a of agents) {
        if (!registry[a]!.requiresProjectTrust || projectTrusted(registry[a]!, wt, env)) continue;
        if (!written.some((l) => l.agents.includes(a))) continue;
        plan.needsYou.push({
          reason_code: "pi_untrusted", agent: a, scope: scopeId,
          action: `${a} will not load project resources from ${wt} until you trust that folder. Open ${a} there and answer Trust, or start it with --approve.`,
        });
      }
    }
    if (!checked) {
      for (const p of [...desired.keys(), ...Object.keys(state.links)]) {
        if (!co.worktrees.some((w) => inside(w, p))) continue;
        desired.delete(p);
        held.add(p);
      }
      plan.needsYou.push({
        reason_code: "tracked_check_failed", scope: scopeId,
        action: `git ls-files failed in ${co.path}; fix the checkout, then sync again.`,
      });
      continue;
    }
    if (co.worktrees.length) {
      plan.actions.push(await excludeAction(co, []));
    }
  }

  for (const link of desired.values()) {
    for (const a of link.agents) {
      const m = registry[a]!.manualOnly;
      if (!m || policy.skills[link.skill]?.invocation !== "manual" || hasMarker(link.target, m)) continue;
      needs(`manual\0${a}\0${link.skill}`, { reason_code: "manual_marker_missing", agent: a, action: markerAction(link.target, m) });
    }
  }

  // A checkout that still exists but was not scanned this run (git refused it, or it left the search roots) keeps its links.
  const userRoots = new Set(Object.values(registry).flatMap((d) => [...d.skillRoots.user.map((r) => r.path), ...(d.retiredUserRoots ?? [])].map((p) => realish(expandHome(p)))));
  const unscanned = (p: string) => !covered.some((w) => inside(w, p)) && !userRoots.has(realish(dirname(p))) && existsSync(dirname(p));
  // A source whose pinned tree is not fetched has no skills to plan, so its installed links keep serving until the tree arrives.
  const unfetched = Object.values(catalog).filter((c) => c.tree === null).map((c) => sourceRoot(c.alias));
  const unlinks: UnlinkAction[] = Object.entries(state.links)
    .filter(([p, target]) => !desired.has(p) && !held.has(p) && !unfetched.some((r) => inside(r, target)) && (scope === "all" ? !unscanned(p) : covered.some((w) => inside(w, p)) && !readersSee(p, basename(p))))
    .map(([path, target]) => ({ kind: "unlink", skill: basename(path), path, target }));
  const links = [...desired.values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const a of plan.actions) {
    if (a.kind === "exclude") a.paths = links.map((l) => l.path).filter((p) => a.worktrees.some((w) => inside(w, p)));
  }
  plan.actions = [...links, ...unlinks, ...plan.actions];
  return plan;
}

const stripLong = (p: string) => p.replace(/^\\\\\?\\/, "");
const sameTarget = (link: string, current: string, expected: string) =>
  normalize(resolve(dirname(link), stripLong(current))) === normalize(resolve(stripLong(expected)));

async function lstatOrNull(p: string) {
  try {
    return await lstat(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
const defaultCreator: LinkCreator = (target, path, type) => symlink(target, path, type);

export async function createDirLink(target: string, link: string, opts: LinkOptions = {}): Promise<LinkOutcome> {
  const platform = opts.platform ?? process.platform;
  const create = opts.creator ?? defaultCreator;
  const mv = opts.rename ?? rename;
  const rmLink = opts.unlink ?? unlink;
  const tmp = `${link}.${NAME}-${process.pid}-${Date.now()}`;
  const bak = `${tmp}.old`;
  const leftovers: string[] = [];
  const drop = async (p: string) => {
    try {
      await rmLink(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") leftovers.push(p);
    }
  };
  const fail = async (...paths: string[]): Promise<LinkOutcome> => {
    for (const p of paths) await drop(p);
    return { kind: "failed", leftovers };
  };

  const attempts: ("dir" | "junction")[] =
    platform !== "win32" ? ["dir"] : opts.prefer === "junction" ? ["junction", "dir"] : ["dir", "junction"];
  let made: "symlink" | "junction" | null = null;
  for (const type of attempts) {
    try {
      await create(target, tmp, type);
      made = type === "dir" ? "symlink" : "junction";
      break;
    } catch {
      await rm(tmp, { force: true }).catch(() => leftovers.push(tmp));
    }
  }
  if (!made) return { kind: "failed", leftovers };
  try {
    await mv(tmp, link);
    return { kind: made, leftovers };
  } catch {
    const st = await lstat(link).catch(() => null);
    if (!st?.isSymbolicLink()) return fail(tmp);
    try {
      await mv(link, bak);
    } catch {
      return fail(tmp);
    }
    try {
      await mv(tmp, link);
    } catch {
      try {
        await mv(bak, link);
      } catch {
        leftovers.push(bak);
      }
      return fail(tmp);
    }
    await drop(bak);
    return { kind: made, leftovers };
  }
}

export async function writeExclude(a: ExcludeAction, state: State, extra: string[] = []) {
  const kept = Object.keys(state.keys).filter((k) => k.startsWith("exclude:")).map((k) => k.slice(8));
  const worktreeOf = worktreeLookup(a.worktrees);
  const lines = [...Object.keys(state.links), ...kept, ...extra].flatMap((p) => {
    const w = worktreeOf(p);
    return w ? [`/${posixRel(w, p)}`] : [];
  });
  let current = "";
  try {
    current = await readFile(a.file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = mergeExclude(current, lines, NAME);
  if (next === current) return;
  await mkdir(dirname(a.file), { recursive: true });
  const tmp = `${a.file}.${NAME}-${process.pid}`;
  try {
    await writeFile(tmp, next);
    await replaceFile(tmp, a.file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function applyLinks(actions: Action[], state: State, opts: LinkOptions = {}, release: string[] = []): Promise<LinkResult> {
  const out: LinkResult = { changed: [], needsYou: [], unchanged: [], outcomes: [] };
  const scopeOf = (path: string) => (inside(expandHome("~"), path) ? "user" : "repo");
  const where = (a: LinkAction) => a.scope;
  const failed = (path: string, why: string) => {
    out.needsYou.push({ reason_code: "link_failed", action: `Could not update ${path} (${why}); fix it, then sync again.` });
    out.outcomes.push({ item: `skill:${basename(path)}`, agent: "all", scope: scopeOf(path), layer: "config", before: "absent", after: "absent", state: "failed", reason_code: "link_failed", file: path });
  };
  const collision = (path: string) => {
    out.needsYou.push({ reason_code: "collision", action: `Move or remove ${path}; ${NAME} does not replace what it did not create.` });
    out.outcomes.push({ item: `skill:${basename(path)}`, agent: "all", scope: scopeOf(path), layer: "config", before: "absent", after: "absent", state: "failed", reason_code: "collision", file: path });
  };

  // A path that git now tracks stops being ours: the link is left in place and never rewritten.
  for (const path of release) delete state.links[path];

  const make = async (a: LinkAction, verb: string) => {
    await mkdir(dirname(a.path), { recursive: true });
    const { kind, leftovers } = await createDirLink(a.target, a.path, opts);
    for (const p of leftovers) {
      out.needsYou.push({ reason_code: "stray_link", action: `Remove ${p}; an agent may load it as an extra skill.` });
    }
    if (kind === "failed") return failed(a.path, "no symlink or junction could be created");
    state.links[a.path] = a.target;
    out.changed.push({ operation: "link", item: `skill:${a.skill}`, summary: `${verb} skill:${a.skill} in ${dirname(a.path)}` });
    for (const agent of a.agents) {
      out.outcomes.push({ item: `skill:${a.skill}`, agent, scope: where(a), layer: "config", before: "absent", after: "linked", state: "applied", file: a.path });
    }
  };

  const step = async (a: LinkAction | UnlinkAction) => {
    const st = await lstatOrNull(a.path);
    const owned = state.links[a.path];
    const current = st?.isSymbolicLink() ? await readlink(a.path) : null;
    const ownedIntact = owned !== undefined && current !== null && sameTarget(a.path, current, owned);
    if (owned !== undefined && !ownedIntact) delete state.links[a.path];

    if (a.kind === "unlink") {
      if (ownedIntact) {
        await unlink(a.path);
        delete state.links[a.path];
        out.changed.push({ operation: "unlink", item: `skill:${a.skill}`, summary: `Removed skill:${a.skill} from ${dirname(a.path)}` });
        out.outcomes.push({ item: `skill:${a.skill}`, agent: "all", scope: scopeOf(a.path), layer: "config", before: "linked", after: "absent", state: "applied", file: a.path });
      } else if (st) {
        out.unchanged.push({ items: [`skill:${a.skill}`], reason_code: "modified_link", reason: `${a.path} was changed by hand; ${NAME} left it` });
        out.outcomes.push({ item: `skill:${a.skill}`, agent: "all", scope: scopeOf(a.path), layer: "config", before: "linked", after: "linked", state: "unchanged", reason_code: "modified_link", file: a.path });
      }
      return;
    }
    if (!st) await make(a, "Linked");
    else if (ownedIntact) {
      if (!sameTarget(a.path, current!, a.target)) await make(a, "Relinked");
    } else if (current !== null && owned === undefined && sameTarget(a.path, current, a.target)) {
      out.unchanged.push({ items: [`skill:${a.skill}`], reason_code: "unowned_link", reason: `${a.path} already links to the library but was not made by ${NAME}` });
      for (const agent of a.agents) {
        out.outcomes.push({ item: `skill:${a.skill}`, agent, scope: where(a), layer: "config", before: "linked", after: "linked", state: "unchanged", reason_code: "unowned_link", file: a.path });
      }
    } else collision(a.path);
  };

  const excludes = actions.filter((a): a is ExcludeAction => a.kind === "exclude");
  const blocked: string[] = [];
  for (const x of excludes) {
    try {
      await writeExclude(x, state, x.paths);
    } catch (e) {
      blocked.push(...x.worktrees);
      out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errCode(e)}); fix it, then sync again.` });
    }
  }
  try {
    for (const a of actions) {
      if (a.kind === "exclude" || (a.kind === "link" && blocked.some((w) => inside(w, a.path)))) continue;
      try {
        await step(a);
      } catch (e) {
        failed(a.path, errCode(e));
      }
      if (a.kind === "link" && a.fallback && state.links[a.path] !== undefined) state.keys[FALLBACK + a.path] = "1";
      else if (a.kind === "link") delete state.keys[FALLBACK + a.path];
    }
  } finally {
    for (const p of fallbackLinks(state)) if (state.links[p] === undefined) delete state.keys[FALLBACK + p];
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
