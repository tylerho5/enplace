import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { builtinAgents, envDir, type Env } from "./agents/registry.js";
import { discoverCheckouts, expandHome, type Checkout, type Device } from "./device.js";
import { runCommand, type Runner } from "./exec.js";
import { runGit } from "./git.js";
import { indexedText, indexKey, indexView, listed } from "./gitindex.js";
import type { DeviceInventory, PluginEntry } from "./inventory.js";
import { NAME } from "./name.js";
import { agentLabel } from "./output.js";
import type { External, Verb } from "./policy/types.js";

export type ExternalEntries = Record<string, External>;

export interface ExternalOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  pluginsFile?: string;
  managedSettingsFile?: string;
  // Claude's cache of the server-managed settings; defaults to remote-settings.json in the Claude config folder
  remoteSettingsFile?: string;
  run?: Runner;
  checkouts?: Checkout[];
  previous?: Record<string, Readonly<External>>;
  previousPlugins?: readonly PluginEntry[];
  // per agent, plugin names enplace installs there itself
  managedPlugins?: Readonly<Record<string, readonly string[]>>;
  // plugin name -> aliases of the sources that plugin is a copy of
  sourceAliases?: Readonly<Record<string, readonly string[]>>;
  // repo-only skill names the policy has entries for; a scan that stops finding one keeps its record and reports it through onKept
  policySkills?: readonly string[];
  onKept?: (skill: string) => void;
  // items enplace itself wrote into a file, by absolute path, so they never read as your local edit
  ownedItems?: (file: string) => readonly string[];
  now?: Date;
}

// Entry ids: plugin:<name>, connector:<name>, repo-skills:<identity>, repo-mcp:<identity>, local-mcp:<identity>.
interface ControlSpec {
  text: string;
  allows: readonly Verb[];
  sourceKind: string;
  ownerAction: string;
  state: string;
  next: string;
}

export const CONTROLS = {
  plugin: {
    text: "none", allows: [], sourceKind: "org plugin", ownerAction: "Ask the org administrator to change the plugin policy",
    state: "org-enabled", next: `Change the org policy, then run ${NAME} sync`,
  },
  userPlugin: {
    text: "none", allows: [], sourceKind: "plugin installed outside enplace", ownerAction: "Turn the plugin off where it is installed",
    state: "installed", next: `Turn it off, then run ${NAME} sync and retry`,
  },
  connector: {
    text: 'off for all (connectors = "off")', allows: [], sourceKind: "connector",
    ownerAction: 'Set connectors = "off" under [agents.claude], or remove the connector in claude.ai',
    state: "connected", next: `Change the connector in claude.ai, then run ${NAME} sync`,
  },
  repoSkills: {
    text: "per agent and repo: your copy, the repo's copy, or off", allows: ["give", "deny", "only"], sourceKind: "team-committed skill",
    ownerAction: "Ask the repo owners to change the committed skill, or add a personal skill of the same name",
    state: "team-committed", next: `Change the committed copy in that repo, then run ${NAME} sync`,
  },
  repoMcp: {
    text: "per agent and repo: on or off", allows: ["give", "deny", "only"], sourceKind: "team-committed MCP server", ownerAction: "Ask the repo owners to change the committed .mcp.json",
    state: "team-committed", next: `Change the committed .mcp.json in that repo, then run ${NAME} sync`,
  },
  localMcp: {
    text: "per agent and repo: on or off", allows: ["give", "deny", "only"], sourceKind: "MCP server from your local edit to a committed .mcp.json",
    ownerAction: "Change or remove the server in your local copy of that repo's .mcp.json",
    state: "local-edit", next: `Change your local .mcp.json in that repo, then run ${NAME} sync`,
  },
} as const satisfies Record<string, ControlSpec>;

const BY_PREFIX: Record<string, ControlSpec> = {
  "plugin:": CONTROLS.plugin,
  "connector:": CONTROLS.connector,
  "repo-skills:": CONTROLS.repoSkills,
  "repo-mcp:": CONTROLS.repoMcp,
  "local-mcp:": CONTROLS.localMcp,
};
const USER_PLUGIN = "user, installed plugin";
const specFor = (key: string, e: Readonly<External>): ControlSpec | undefined =>
  key.startsWith("plugin:") && e.owner === USER_PLUGIN ? CONTROLS.userPlugin : Object.entries(BY_PREFIX).find(([p]) => key.startsWith(p))?.[1];

// How a user turns a plugin off in each agent that has a plugin system.
const PLUGIN_OFF: Record<string, string> = {
  claude: "claude plugin disable",
  codex: "codex plugin remove, or enabled = false under its [plugins] table in config.toml",
};

function ownerAction(key: string, e: Readonly<External>, spec: ControlSpec): string {
  if (spec !== CONTROLS.userPlugin) return spec.ownerAction;
  const how = e.agents.filter((a) => PLUGIN_OFF[a]).map((a) => `${agentLabel(a)}: ${PLUGIN_OFF[a]}`);
  return `Turn off ${key.slice("plugin:".length)} where it is installed${how.length ? ` (${how.join("; ")})` : ""}`;
}

// A plugin providing source:<alias> copies that source: giving the source is fine, but deny and only miss the copy.
const RESTRICTS: readonly Verb[] = ["deny", "only"];

function serves(key: string, e: Readonly<External>, item: string, verb: Verb): boolean {
  if (e.provides.includes(item)) return !item.startsWith("source:") || RESTRICTS.includes(verb);
  if (!RESTRICTS.includes(verb) || !key.startsWith("plugin:") || !item.startsWith("skill:")) return false;
  if (!e.provides.some((p) => p.startsWith("source:"))) return false;
  return e.provides.includes(`skill:${key.slice("plugin:".length)}:${item.slice("skill:".length)}`);
}

export interface Refusal {
  reason_code: "external_read_only";
  entry: string;
  owner: string;
  item: string;
  verb: Verb;
  source_kind: string;
  owner_action: string;
  state: string;
  next: string;
}

// What an edit or an entry asks of its items: give within its agents, or restrict them (deny, only).
export interface Ask {
  verb: Verb;
  items: string[];
}

// An entry no target agent sees cannot conflict, except with only, which acts outside its target.
export function checkControl(
  ask: Ask, entries: Record<string, Readonly<External>>, owned: ReadonlySet<string> = new Set(), target?: { agents?: string[] | null },
): Refusal | null {
  const agents = ask.verb !== "only" && target?.agents?.length ? target.agents : null;
  for (const item of ask.items) {
    if (owned.has(item)) continue;
    for (const key of Object.keys(entries).sort()) {
      const e = entries[key]!;
      const spec = specFor(key, e);
      if (!spec || !serves(key, e, item, ask.verb)) continue;
      if (agents && !e.agents.some((a) => agents.includes(a))) continue;
      if (spec.allows.includes(ask.verb)) continue;
      return {
        reason_code: "external_read_only", entry: key, owner: e.owner ?? "", item, verb: ask.verb,
        source_kind: spec.sourceKind, owner_action: ownerAction(key, e, spec), state: spec.state, next: spec.next,
      };
    }
  }
  return null;
}

const parseOrNull = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const dirs = (d: string) => {
  try {
    return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};
const hasFile = (f: string) => { try { readFileSync(f); return true; } catch { return false; } };
const uniq = (xs: string[]) => [...new Set(xs)].sort();
const pluginName = (key: string) => key.split("@")[0]!;

export function managedSettingsPath(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (platform === "win32") return "C:\\ProgramData\\ClaudeCode\\managed-settings.json";
  return "/etc/claude-code/managed-settings.json";
}

export function mcpServerNames(doc: unknown, bareMap = false): string[] {
  const d = obj(doc);
  if (d.mcpServers !== undefined) return Object.keys(obj(d.mcpServers));
  const vals = Object.values(d);
  return bareMap && vals.length > 0 && vals.every((v) => v && typeof v === "object" && !Array.isArray(v)) ? Object.keys(d) : [];
}

const SCOPE_RANK: Record<string, number> = { everywhere: 3, user: 2, project: 1 };

function pluginContents(dir: string | null, manifest: string | null): { skills: string[]; mcp: string[] } {
  if (!dir) return { skills: [], mcp: [] };
  const skills = dirs(join(dir, "skills")).filter((s) => hasFile(join(dir, "skills", s, "SKILL.md")));
  const declared = manifest ? obj(readJson(join(dir, manifest))).mcpServers : undefined;
  const fromManifest = typeof declared === "string" ? mcpServerNames(readJson(join(dir, declared)), true) : Object.keys(obj(declared));
  return { skills: uniq(skills), mcp: uniq([...mcpServerNames(readJson(join(dir, ".mcp.json")), true), ...fromManifest]) };
}

type Found = Map<string, Pick<External, "owner" | "scope" | "provides">>;

const treeProvides = (name: string, dir: string, manifest: string) => {
  const c = pluginContents(dir, manifest);
  return [...c.skills.map((s) => `skill:${name}:${s}`), ...c.mcp.map((m) => `mcp:${m}`)];
};

// Plugin ids the organization turns on for Claude: managed-settings.json on disk, and the server-managed settings
// Claude caches in remote-settings.json.
function orgPluginIds(files: string[]): Set<string> {
  return new Set(files.flatMap((f) => Object.entries(obj(obj(readJson(f)).enabledPlugins)).filter(([, v]) => v === true).map(([k]) => k)));
}

// Claude adds and drops its install records for org plugins as it rereads the policy, so an org plugin is recorded
// from the policy, and a record of scope "managed" the policy no longer names is left out.
const isOrgRecord = (i: Record<string, unknown>) => i.scope === "managed";

function claudeExternal(
  pluginsFile: string, settingsFile: string, orgIds: ReadonlySet<string>, skip: ReadonlySet<string>, checkouts: Checkout[],
  previous: Record<string, Readonly<External>>,
): Found {
  const toggles = (file: string) => obj(obj(readJson(file)).enabledPlugins);
  const user = toggles(settingsFile);
  const projects = new Map<string, Record<string, unknown>>();
  const atProject = (path: string) => {
    let settings = projects.get(path);
    if (!settings) {
      settings = { ...toggles(join(path, ".claude/settings.json")), ...toggles(join(path, ".claude/settings.local.json")) };
      projects.set(path, settings);
    }
    return settings;
  };
  const worktrees = checkouts.flatMap((co) => co.worktrees);
  const managed = new Set([...orgIds].map(pluginName));
  const installed = obj(obj(readJson(pluginsFile)).plugins);
  const found = new Map<string, { provides: string[]; scopes: Set<string> }>();
  for (const [key, installs] of Object.entries(installed)) {
    const name = pluginName(key);
    if (skip.has(name)) continue;
    for (const inst of Array.isArray(installs) ? installs : []) {
      const i = obj(inst);
      if (isOrgRecord(i) && !managed.has(name)) continue;
      const project = typeof i.projectPath === "string" ? i.projectPath : null;
      const on = project ? (atProject(project)[key] ?? user[key]) !== false
        : user[key] !== false || worktrees.some((wt) => atProject(wt)[key] === true);
      if (!managed.has(name) && !on) continue;
      const cur = found.get(name) ?? { provides: [], scopes: new Set<string>() };
      if (typeof i.scope === "string") cur.scopes.add(i.scope);
      if (typeof i.installPath === "string") cur.provides.push(...treeProvides(name, i.installPath, CLAUDE_MANIFEST));
      found.set(name, cur);
    }
  }
  for (const name of managed) {
    if (found.has(name) || skip.has(name)) continue;
    const kept = (previous[`plugin:${name}`]?.provides ?? []).filter((p) => !p.startsWith("source:"));
    found.set(name, { provides: [...kept], scopes: new Set() });
  }
  return new Map([...found].map(([name, f]) => {
    const isManaged = managed.has(name);
    return [name, {
      owner: isManaged ? "organization, managed settings" : USER_PLUGIN,
      scope: isManaged ? "everywhere" : f.scopes.has("user") ? "user" : "project",
      provides: f.provides,
    }];
  }));
}

// Codex keeps [plugins."<name>@<marketplace>"] in config.toml and each install under plugins/cache/<marketplace>/<name>/<version>.
function codexExternal(home: string, skip: ReadonlySet<string>): Found {
  let doc: Record<string, unknown>;
  try {
    doc = obj(parseToml(readFileSync(join(home, "config.toml"), "utf8")));
  } catch {
    return new Map();
  }
  const found: Found = new Map();
  for (const [key, entry] of Object.entries(obj(doc.plugins))) {
    const [name, market] = [pluginName(key), key.slice(key.indexOf("@") + 1)];
    if (obj(entry).enabled === false || skip.has(name)) continue;
    const base = join(home, "plugins", "cache", market, name);
    const provides = key.includes("@") ? dirs(base).flatMap((v) => treeProvides(name, join(base, v), CODEX_MANIFEST)) : [];
    found.set(name, { owner: USER_PLUGIN, scope: "user", provides: [...(found.get(name)?.provides ?? []), ...provides] });
  }
  return found;
}

function addPlugins(out: ExternalEntries, agent: string, found: Found, aliases: Readonly<Record<string, readonly string[]>>) {
  for (const [name, f] of found) {
    const key = `plugin:${name}`;
    const prev = out[key];
    const wider = prev && (SCOPE_RANK[prev.scope ?? ""] ?? 0) >= (SCOPE_RANK[f.scope ?? ""] ?? 0) ? prev : f;
    out[key] = {
      owner: wider.owner, agents: uniq([...(prev?.agents ?? []), agent]), scope: wider.scope,
      provides: uniq([...(prev?.provides ?? []), ...f.provides, ...(aliases[name] ?? []).map((a) => `source:${a}`)]),
      control: CONTROLS.plugin.text,
    };
  }
}

const CLAUDE_MANIFEST = ".claude-plugin/plugin.json";
const CODEX_MANIFEST = ".codex-plugin/plugin.json";
const str = (v: unknown) => (typeof v === "string" ? v : null);
const lastSegment = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

function plugin(agent: PluginEntry["agent"], id: string, at: Pick<PluginEntry, "scope" | "projects" | "enabled" | "installPath">, manifest: string): PluginEntry {
  const i = id.indexOf("@");
  return {
    agent, id, name: i > 0 ? id.slice(0, i) : id, marketplace: i > 0 ? id.slice(i + 1) : null, ...at,
    projects: uniq(at.projects), ...pluginContents(at.installPath, manifest),
  };
}

function claudePlugins(installedFile: string, settingsFile: string, orgIds: ReadonlySet<string>, previous: readonly PluginEntry[]): PluginEntry[] {
  const enabled = obj(obj(readJson(settingsFile)).enabledPlugins);
  const installed = obj(obj(readJson(installedFile)).plugins);
  const org = [...orgIds].map((id) => {
    const list = (Array.isArray(installed[id]) ? installed[id] : []).map(obj);
    const path = str(list.find(isOrgRecord)?.installPath) ?? list.map((i) => str(i.installPath)).find((p) => p !== null) ?? null;
    const before = previous.find((p) => p.agent === "claude" && p.id === id);
    const entry = plugin("claude", id, { scope: "managed", projects: [], enabled: true, installPath: path ?? before?.installPath ?? null }, CLAUDE_MANIFEST);
    return path === null && before ? { ...entry, skills: before.skills, mcp: before.mcp } : entry;
  });
  return [...org, ...Object.entries(installed).flatMap(([id, installs]) => {
    if (orgIds.has(id)) return [];
    const all = (Array.isArray(installs) ? installs : []).map(obj);
    const list = all.filter((i) => !isOrgRecord(i));
    if (all.length && !list.length) return [];
    const user = list.find((i) => i.scope === "user");
    return plugin("claude", id, {
      scope: user || !list.length ? "user" : "project",
      projects: list.filter((i) => i !== user).flatMap((i) => str(i.projectPath) ?? []),
      enabled: enabled[id] === true,
      installPath: str(user?.installPath) ?? list.map((i) => str(i.installPath)).find((p) => p !== null) ?? null,
    }, CLAUDE_MANIFEST);
  })];
}

function codexPlugins(dir: string): PluginEntry[] {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(readFileSync(join(dir, "config.toml"), "utf8")) as Record<string, unknown>;
  } catch {
    return [];
  }
  return Object.entries(obj(doc.plugins)).map(([id, v]) => {
    const [name, marketplace] = [id.split("@")[0]!, id.split("@")[1]];
    const base = marketplace ? join(dir, "plugins", "cache", marketplace, name) : null;
    const version = base ? dirs(base).sort().at(-1) : undefined;
    return plugin("codex", id, {
      scope: "user", projects: [], enabled: obj(v).enabled !== false, installPath: base && version ? join(base, version) : null,
    }, CODEX_MANIFEST);
  });
}

const NPM_SOURCE = /^npm:((?:@[^/@]+\/)?[^/@]+)/;
const PI_FILTERS = ["extensions", "skills", "prompts", "themes"] as const;

// git:github.com/o/r@ref, https://github.com/o/r.git and ssh://git@github.com/o/r all install under git/github.com/o/r.
function gitRepoPath(source: string): string | null {
  const m = /^(?:git:|https?:\/\/|ssh:\/\/)(.+)$/.exec(source);
  if (!m) return null;
  let rest = m[1]!.replace(/^[^@/]+@/, "").replace(/^([^/:]+):/, "$1/");
  const at = rest.indexOf("@", rest.lastIndexOf("/"));
  if (at >= 0) rest = rest.slice(0, at);
  return rest.replace(/\.git$/, "");
}

function piPackage(dir: string, raw: unknown): PluginEntry | null {
  const o = typeof raw === "string" ? { source: raw } : obj(raw);
  const source = str(o.source);
  if (!source) return null;
  const npm = NPM_SOURCE.exec(source)?.[1];
  const git = npm ? null : gitRepoPath(source);
  const local = npm || git ? null : /^([A-Za-z]:[\\/]|[\\/])/.test(source) ? source : join(dir, source);
  const path = npm ? join(dir, "npm", "node_modules", ...npm.split("/")) : git ? join(dir, "git", ...git.split("/")) : local!;
  const installPath = existsSync(path) ? path : null;
  const pkgName = local && installPath ? str(obj(readJson(join(installPath, "package.json"))).name) : null;
  return {
    agent: "pi", id: source, name: lastSegment(npm ?? git ?? pkgName ?? source), marketplace: null, scope: "user", projects: [],
    enabled: !PI_FILTERS.every((k) => Array.isArray(o[k]) && (o[k] as unknown[]).length === 0),
    installPath, ...pluginContents(installPath, null),
  };
}

function piPlugins(dir: string): PluginEntry[] {
  const pkgs = obj(readJson(join(dir, "settings.json"))).packages;
  return (Array.isArray(pkgs) ? pkgs : []).flatMap((p) => piPackage(dir, p) ?? []);
}

export function parseConnectors(stdout: string): string[] {
  const names: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^claude\.ai (.+?):\s/.exec(line.trim());
    if (m) names.push(m[1]!);
  }
  return uniq(names);
}

async function connectors(run: Runner, previous: Record<string, Readonly<External>>, out: ExternalEntries) {
  let stdout: string | null = null;
  try {
    const res = await run("claude", ["mcp", "list"], { timeoutMs: 30_000 });
    if (res.status === 0) stdout = res.stdout;
  } catch {
    stdout = null;
  }
  if (stdout === null) {
    for (const [k, v] of Object.entries(previous)) if (k.startsWith("connector:")) out[k] = { ...v };
    return;
  }
  for (const name of parseConnectors(stdout)) {
    out[`connector:${name}`] = {
      owner: "claude.ai account", agents: ["claude"], scope: "everywhere",
      provides: [`mcp:claude.ai ${name}`], control: CONTROLS.connector.text,
    };
  }
}

async function tracked(dir: string, path: string): Promise<string[]> {
  const at = await indexView(dir);
  const key = at && indexKey(at, path, true);
  if (at && key !== null) return listed(at, key);
  const r = await runGit(dir, ["ls-files", "-z", "--", path]);
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

async function skipWorktree(dir: string, file: string): Promise<boolean | undefined> {
  const at = await indexView(dir);
  const key = at && indexKey(at, file, true);
  const e = at && key !== null ? at.view.entries.get(key) : undefined;
  if (e) return e.tag.toUpperCase() === "S";
  return (await runGit(dir, ["ls-files", "-v", "--", file]).catch(() => null))?.stdout.toUpperCase().startsWith("S ");
}

async function committedText(dir: string, file: string): Promise<string | null> {
  const text = await indexedText(dir, file);
  if (text !== undefined) return text;
  const r = await runGit(dir, ["show", `:${file}`]).catch(() => null);
  return r?.status === 0 ? r.stdout : null;
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

async function repos(env: Env, checkouts: Checkout[], previous: Record<string, Readonly<External>>, out: ExternalEntries, opts: ExternalOptions) {
  const agents = Object.values(builtinAgents(env)).filter((a) => a.id !== "generic");
  const roots = [...new Set(agents.flatMap((a) => a.skillRoots.project.map((r) => r.path)))];
  const mcpFiles = [...new Set(agents.flatMap((a) => (a.mcp.project ? [a.mcp.project] : [])))];
  const skills = new Map<string, { provides: Set<string>; agents: Set<string> }>();
  const servers = new Map<string, { provides: Set<string>; agents: Set<string> }>();
  const local = new Map<string, { provides: Set<string>; agents: Set<string> }>();
  const slot = (m: typeof skills, id: string) => m.get(id) ?? m.set(id, { provides: new Set(), agents: new Set() }).get(id)!;

  for (const c of checkouts) {
    if (!c.identity) continue;
    for (const root of roots) {
      const files = await tracked(c.path, root);
      const folders = new Set(files.filter((f) => f.endsWith("/SKILL.md") && f.split("/").length === root.split("/").length + 2).map((f) => f.split("/").at(-2)!));
      if (!folders.size) continue;
      const s = slot(skills, c.identity);
      folders.forEach((f) => s.provides.add(`skill:${f}`));
      // A root that is a symlink to this one (.claude/skills -> ../.agents/skills) reaches the same skills.
      const real = realOrNull(join(c.path, root));
      const reaches = (path: string) => path === root || (real !== null && realOrNull(join(c.path, path)) === real);
      agents.filter((a) => a.skillRoots.project.some((r) => reaches(r.path))).forEach((a) => s.agents.add(a.id));
    }
    for (const file of mcpFiles) {
      if (!(await tracked(c.path, file)).includes(file)) continue;
      const s = slot(servers, c.identity);
      // A file enplace edits under skip-worktree is read as the index has it, so its edits never read as the team's.
      const committed = (await skipWorktree(c.path, file)) ? await committedText(c.path, file) : undefined;
      const doc = committed === undefined ? readJson(join(c.path, file)) : committed === null ? null : parseOrNull(committed);
      for (const n of mcpServerNames(doc)) s.provides.add(`mcp:${n}`);
      const readers = agents.filter((a) => a.mcp.project === file);
      readers.forEach((a) => s.agents.add(a.id));
      if (committed === undefined) continue;
      // Under skip-worktree the file on disk is yours: each server it adds or changes over the committed one is your edit.
      const owned = new Set(opts.ownedItems?.(join(c.path, file)) ?? []);
      const disk = readJson(join(c.path, file));
      const def = (d: unknown, n: string) => obj(obj(d).mcpServers)[n];
      const edits = mcpServerNames(disk).filter((n) => !owned.has(`mcp:${n}`) && !isDeepStrictEqual(def(disk, n), def(doc, n)));
      if (!edits.length) continue;
      const l = slot(local, c.identity);
      edits.forEach((n) => l.provides.add(`mcp:${n}`));
      readers.forEach((a) => l.agents.add(a.id));
    }
  }
  const add = (m: typeof skills, prefix: string, spec: ControlSpec, owner = (id: string) => `repo team, committed to ${id}`) => {
    for (const [id, v] of m) {
      if (!v.provides.size) continue;
      out[`${prefix}:${id}`] = {
        owner: owner(id), agents: uniq([...v.agents]), scope: `repo:${id}`,
        provides: uniq([...v.provides]), control: spec.text,
      };
    }
  };
  add(skills, "repo-skills", CONTROLS.repoSkills);
  add(servers, "repo-mcp", CONTROLS.repoMcp);
  add(local, "local-mcp", CONTROLS.localMcp, (id) => `you, local edits to the committed MCP file in ${id} that git does not track (skip-worktree)`);
  // A scan scoped to one checkout keeps what earlier scans saw in the others.
  const scanned = new Set(checkouts.map((c) => c.identity));
  for (const [k, v] of Object.entries(previous)) {
    const id = /^(?:repo-skills|repo-mcp|local-mcp):(.+)$/.exec(k)?.[1];
    if (id && !scanned.has(id)) out[k] = { ...v };
  }
  // The policy entry would stop parsing and wedge sync if the record went, so it stays until `revoke` removes the entry.
  const shipped = new Set(Object.entries(out).filter(([k]) => k.startsWith("repo-skills:")).flatMap(([, v]) => v.provides.filter((i) => i.startsWith("skill:"))));
  for (const [k, v] of Object.entries(previous)) {
    if (!k.startsWith("repo-skills:") || !scanned.has(k.slice("repo-skills:".length))) continue;
    const gone = v.provides.filter((i) => i.startsWith("skill:") && opts.policySkills?.includes(i.slice(6)) && !shipped.has(i));
    if (!gone.length) continue;
    out[k] = { ...(out[k] ?? v), provides: uniq([...(out[k]?.provides ?? []), ...gone]) };
    gone.forEach((i) => { shipped.add(i); opts.onKept?.(i.slice(6)); });
  }
}

const claudeOrgIds = (claudeDir: string, opts: ExternalOptions) => orgPluginIds([
  opts.managedSettingsFile ?? managedSettingsPath(opts.platform ?? process.platform),
  opts.remoteSettingsFile ?? join(claudeDir, "remote-settings.json"),
]);

export async function discoverExternal(device: Device, opts: ExternalOptions = {}): Promise<ExternalEntries> {
  const env = opts.env ?? process.env;
  const out: ExternalEntries = {};
  const skip = (agent: string) => new Set(opts.managedPlugins?.[agent] ?? []);
  const aliases = opts.sourceAliases ?? {};
  const checkouts = opts.checkouts ?? await discoverCheckouts(device);
  const claudeDir = expandHome(envDir(env, "CLAUDE_CONFIG_DIR", join(homedir(), ".claude")));
  addPlugins(out, "claude", claudeExternal(
    opts.pluginsFile ?? join(claudeDir, "plugins", "installed_plugins.json"),
    join(claudeDir, "settings.json"),
    claudeOrgIds(claudeDir, opts), skip("claude"), checkouts, opts.previous ?? {},
  ), aliases);
  addPlugins(out, "codex", codexExternal(expandHome(envDir(env, "CODEX_HOME", join(homedir(), ".codex"))), skip("codex")), aliases);
  await connectors(opts.run ?? runCommand, opts.previous ?? {}, out);
  await repos(env, checkouts, opts.previous ?? {}, out, opts);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export async function discoverInventory(device: Device, opts: ExternalOptions = {}): Promise<DeviceInventory> {
  const env = opts.env ?? process.env;
  const claudeDir = expandHome(envDir(env, "CLAUDE_CONFIG_DIR", join(homedir(), ".claude")));
  const plugins = [
    ...claudePlugins(
      opts.pluginsFile ?? join(claudeDir, "plugins", "installed_plugins.json"), join(claudeDir, "settings.json"),
      claudeOrgIds(claudeDir, opts), opts.previousPlugins ?? [],
    ),
    ...codexPlugins(expandHome(envDir(env, "CODEX_HOME", join(homedir(), ".codex")))),
    ...piPlugins(expandHome(envDir(env, "PI_CODING_AGENT_DIR", join(homedir(), ".pi", "agent")))),
  ];
  return { device: device.device, observedAt: (opts.now ?? new Date()).toISOString(), plugins, external: await discoverExternal(device, opts) };
}
