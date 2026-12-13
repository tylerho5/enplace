import { normalizeRemote } from "../identity.js";
import { describeReach, literalScopes, reaches } from "./reach.js";
import { BUILTIN_AGENT_IDS, USER_SCOPE, parseItemId, type ItemKind, type Policy, type SourceMode } from "./types.js";

export type EntryTable = "skills" | "mcp" | "hook" | "sources" | "plugins";

export interface EntryRef {
  table: EntryTable;
  key: string;
}

export interface Explanation {
  visible: boolean;
  // the entry that decides this cell; null when the item has none, which leaves it unmanaged
  entry: EntryRef | null;
  retired?: boolean;
  // an unmanaged plugin: enplace leaves the agent's own state alone
  observed?: boolean;
  // a source skill its source's exclude list leaves out
  excluded?: boolean;
}

export interface Effective {
  skills: string[];
  mcp: string[];
  hooks: string[];
  sources: string[];
  plugins: { on: string[]; off: string[] };
}

export interface Cell {
  on: boolean;
  entry: EntryRef | null;
}

export interface Matrix {
  columns: string[];
  rows: { item: string; cells: Cell[] }[];
}

const MATRIX_BUILTIN_AGENTS = BUILTIN_AGENT_IDS.filter((a) => a !== "generic");

const TABLE: Record<ItemKind, EntryTable> = { skill: "skills", mcp: "mcp", hook: "hook", source: "sources", plugin: "plugins" };

export function entryRef(item: string): EntryRef | null {
  const parsed = parseItemId(item);
  return parsed ? { table: TABLE[parsed.kind], key: parsed.name } : null;
}

const bareKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
export const entryName = (e: EntryRef) => `${e.table}.${bareKey(e.key)}`;

const itemOf = (e: EntryRef) => `${Object.entries(TABLE).find(([, t]) => t === e.table)![0]}:${e.key}`;

// "skills.x reaches every agent except claude everywhere".
export function entryText(p: Policy, e: EntryRef): string {
  const reach = p.reach[itemOf(e)];
  // A hook has no repo scope, so "everywhere" for it means user scope.
  const where = reach && (e.table === "hook" ? describeReach(reach).replace(/everywhere/g, "at user scope") : describeReach(reach));
  return `${entryName(e)} reaches ${where ?? "nothing"}`;
}

// A source's skills, plus the source itself.
export function expandItems(p: Policy, items: string[]): string[] {
  const out = items.flatMap((i) => {
    const parsed = parseItemId(i);
    if (parsed?.kind === "source") return [i, ...(p.sources[parsed.name]?.skills ?? []).map((s) => `skill:${s}`)];
    return [i];
  });
  return [...new Set(out)];
}

export const sourceMode = (p: Policy, alias: string, agent: string): SourceMode => p.sources[alias]?.modes[agent] ?? "flat";

export const sourcesOf = (p: Policy, skill: string): string[] =>
  Object.keys(p.sources).filter((a) => p.sources[a]!.skills?.includes(skill));

// A source that delivers this skill to the cell: it reaches the cell and does not exclude the skill.
export const sourceReaches = (p: Policy, alias: string, skill: string, agent: string, repo: string | null): boolean => {
  const reach = p.reach[`source:${alias}`];
  return !!reach && !p.sources[alias]!.exclude.includes(skill) && reaches(p.groups, reach, agent, repo);
};

export function explain(p: Policy, item: string, agent: string, repo: string | null): Explanation {
  const parsed = parseItemId(item);
  const ref = entryRef(item);
  const own = p.reach[item];
  if (parsed?.kind === "skill" && p.skills[parsed.name]?.lifecycle === "retired") return { visible: false, entry: ref, retired: true };
  // A hook is delivered to the agent's user-level hooks file, so no repo scope sees it.
  if (parsed?.kind === "hook" && repo !== null) return { visible: false, entry: own ? ref : null };
  if (own && reaches(p.groups, own, agent, repo)) return { visible: true, entry: ref };
  if (parsed?.kind === "skill") {
    const via = sourcesOf(p, parsed.name);
    const on = via.find((a) => sourceReaches(p, a, parsed.name, agent, repo));
    if (on) return { visible: true, entry: { table: "sources", key: on } };
    if (!own && via.length) {
      const alias = via[0]!;
      return { visible: false, entry: { table: "sources", key: alias }, ...(p.sources[alias]!.exclude.includes(parsed.name) ? { excluded: true } : {}) };
    }
  }
  if (own) return { visible: false, entry: ref };
  return { visible: false, entry: null, ...(parsed?.kind === "plugin" ? { observed: true } : {}) };
}

export const visible = (p: Policy, item: string, agent: string, repo: string | null): boolean =>
  explain(p, item, agent, repo).visible;

export type RepoChoice = "subscribe" | "override" | "disable";

// For a repo that ships the item in tracked files: use the repo's copy, use yours and hide the repo's, or turn it off.
// null where the item has no entry or is a retired skill (the repo's copy stays, unmanaged) or the repo does not ship it (the reach decides).
export function repoChoice(p: Policy, item: string, agent: string, repo: string, ships: boolean): RepoChoice | null {
  if (!ships || !p.reach[item] || explain(p, item, agent, repo).retired) return null;
  const copy = p.repoCopy?.[item];
  if (copy && reaches(p.groups, copy, agent, repo)) return "subscribe";
  const on = visible(p, item, agent, repo);
  if (p.repoOnly?.includes(item)) return on ? "subscribe" : "disable";
  return on ? "override" : "disable";
}

function candidates(p: Policy): string[] {
  const all = new Set<string>([...Object.keys(p.reach), ...expandItems(p, Object.keys(p.sources).map((s) => `source:${s}`))]);
  return [...all].sort();
}

// Stands for a repo this device never discovered: an entry's "*" takes it in, a named repo or narrower pattern does not.
export const UNDISCOVERED = "\0undiscovered";

export function effective(p: Policy, agent: string, repo: string | null): Effective {
  const out: Effective = { skills: [], mcp: [], hooks: [], sources: [], plugins: { on: [], off: [] } };
  const nativeSkill = (name: string) => sourcesOf(p, name).some((a) => sourceMode(p, a, agent) === "native");
  for (const item of candidates(p)) {
    const parsed = parseItemId(item)!;
    const e = explain(p, item, agent, repo);
    if (parsed.kind === "source") {
      if (e.visible) out.sources.push(parsed.name);
    } else if (parsed.kind === "plugin") {
      if (!e.observed) (e.visible ? out.plugins.on : out.plugins.off).push(parsed.name);
    } else {
      if (!e.visible) continue;
      if (parsed.kind === "skill" && nativeSkill(parsed.name)) continue;
      out[parsed.kind === "skill" ? "skills" : parsed.kind === "hook" ? "hooks" : "mcp"].push(parsed.name);
    }
  }
  return out;
}

// The repo identities the policy names outright, for the matrix columns and the repos a command knows.
export function literalRepos(p: Policy): string[] {
  const tokens = [...Object.values(p.reach).flatMap(literalScopes), ...Object.values(p.groups).flat()];
  const literal = tokens.filter((r) => r !== USER_SCOPE && !r.includes("*") && !p.groups[r] && r.includes("/")).map(normalizeRemote);
  return [...new Set(literal)].sort();
}

// For each repo an entry names that no checkout in `found` is, the items whose entries single the repo out (they treat it
// differently from an undiscovered repo) and that the agent does not already load there as its baseline does: the per-repo
// writes that would make the difference happen only in checkouts.
// `loaded` is what the agent already has in a repo no entry names, which can differ from what the entries ask of an undiscovered repo.
export function namedElsewhere(p: Policy, found: Iterable<string | null>, on: (repo: string) => string[], loaded: string[]): { repo: string; items: string[] }[] {
  const seen = new Set(found);
  const base = new Set(loaded);
  const open = new Set(on(UNDISCOVERED));
  return literalRepos(p).filter((r) => !seen.has(r)).flatMap((repo) => {
    const there = new Set(on(repo));
    const items = [...new Set([...there, ...base])].filter((n) => there.has(n) !== base.has(n) && there.has(n) !== open.has(n)).sort();
    return items.length ? [{ repo, items }] : [];
  });
}

export function matrix(p: Policy, axis: { repo: string | null } | { agent: string }): Matrix {
  const items = candidates(p);
  const cell = (item: string, agent: string, repo: string | null): Cell => {
    const e = explain(p, item, agent, repo);
    return { on: e.visible, entry: e.entry };
  };
  if ("repo" in axis) {
    const columns = [...MATRIX_BUILTIN_AGENTS, ...Object.keys(p.agents).filter((a) => !(MATRIX_BUILTIN_AGENTS as readonly string[]).includes(a) && a !== "generic")];
    return { columns, rows: items.map((item) => ({ item, cells: columns.map((a) => cell(item, a, axis.repo)) })) };
  }
  const columns = [...literalRepos(p), "user"];
  return {
    columns,
    rows: items.map((item) => ({ item, cells: columns.map((c) => cell(item, axis.agent, c === "user" ? null : c)) })),
  };
}
