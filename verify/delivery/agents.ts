import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "smol-toml";
import type { Runner } from "../../src/exec.js";

// What each agent loads, read back from its own files under a scratch HOME. This is the check's model of the agents,
// kept apart from enplace's planners: a fact here that enplace gets wrong shows up as a failing cell.
//
// Where each fact comes from:
// - Claude, Pi, Codex folders, files and levers: the agents' documented behaviour, as enplace's registry and
//   docs/repo-items-and-overlays.md restate it (skillOverrides merges per name across user, project and local
//   settings and "off" turns every copy off; Pi's "!name" filter and Codex's [[skills.config]] path entries turn off
//   only the repo copy, and Codex applies those entries in file order, so the last one for a path wins
//   (src/agents/codex.ts enabledOutsideRegion); a Pi project entry with only `disabled = true` turns a user server
//   off; a trusted Codex project's [mcp_servers.<name>] merges over the user table).
// - Trust: Pi loads project resources only from a folder whose closest trust.json entry is true (default no);
//   Codex reads .codex/config.toml only in a project its config marks trusted. Codex and Claude load project skill
//   folders without trust.
// - Linked worktrees: Claude keys local-scope servers and Codex keys project trust and .codex/config.toml by the
//   main checkout (the "checkout" MCP formats in src/surfaces.ts). That is enplace's assumption, taken here as given.
// - Antigravity: agy 1.5.30's bundled docs: user skills in ~/.gemini/config/skills and one level into each folder the
//   `entries` of ~/.gemini/config/skills.json name, by absolute path or "~/" for HOME; project skills in
//   .agents/skills. enplace writes the absolute form (src/render/skill-manifest.ts), and the read-back accepts both.
//   From enplace's registry only: servers in ~/.gemini/config/mcp_config.json, no project server file, no trust gate
//   and no per-folder off switch.
// - Same-named copies: an agent that finds the name in any root it reads loads the skill once.
// - Project roots are read in the start folder only. Parent folders up to HOME hold no skill folders in the fixture,
//   and HOME's own .agents/skills is the user root.

export const AGENTS = ["claude", "codex", "pi", "antigravity"] as const;
export type AgentId = (typeof AGENTS)[number];

// Where a session starts: its folder, and the main worktree of the checkout it is in (null outside git).
export interface Start {
  dir: string;
  checkout: string | null;
}

export interface Loaded {
  skills: Set<string>;
  mcp: Set<string>;
}

type Hide = "claude-skill-overrides" | "pi-settings-filter" | "codex-skills-config";
type Gate = "pi" | "codex";
type McpRead = "claude-user" | "claude-local" | "json" | "codex";

interface Model {
  // manifest: a JSON file whose entries[].path name more user folders
  skills: { user: string[]; project: string[]; manifest?: string; trust?: Gate; hide?: Hide };
  // project.base: where the file sits, the start folder or its main checkout
  mcp: { user?: { file: string; read: McpRead }; project?: { file: string; read: McpRead; base: "dir" | "checkout"; trust?: Gate } };
}

export const MODELS: Record<AgentId, Model> = {
  claude: {
    skills: { user: [".claude/skills"], project: [".claude/skills"], hide: "claude-skill-overrides" },
    mcp: { user: { file: ".claude.json", read: "claude-user" }, project: { file: ".claude.json", read: "claude-local", base: "checkout" } },
  },
  pi: {
    skills: { user: [".agents/skills", ".pi/agent/skills"], project: [".agents/skills", ".pi/skills"], trust: "pi", hide: "pi-settings-filter" },
    mcp: { user: { file: ".pi/agent/mcp-adapter.json", read: "json" }, project: { file: ".pi/mcp-adapter.json", read: "json", base: "dir", trust: "pi" } },
  },
  codex: {
    skills: { user: [".agents/skills", ".codex/skills"], project: [".agents/skills"], hide: "codex-skills-config" },
    mcp: { user: { file: ".codex/config.toml", read: "codex" }, project: { file: ".codex/config.toml", read: "codex", base: "checkout", trust: "codex" } },
  },
  antigravity: {
    skills: { user: [".gemini/config/skills"], project: [".agents/skills"], manifest: ".gemini/config/skills.json" },
    mcp: { user: { file: ".gemini/config/mcp_config.json", read: "json" } },
  },
};

const json = (p: string): Record<string, any> => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {});
const toml = (p: string): Record<string, any> => (existsSync(p) ? parse(readFileSync(p, "utf8")) : {});
// Agents compare paths as the OS does: case-insensitive with either slash on Windows.
const key = (p: string) => {
  const r = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
};

function trusted(gate: Gate | undefined, home: string, start: Start): boolean {
  if (!gate) return true;
  if (gate === "codex") {
    const projects = (toml(join(home, ".codex/config.toml")).projects ?? {}) as Record<string, { trust_level?: string }>;
    const at = key(start.checkout ?? start.dir);
    return Object.entries(projects).some(([p, v]) => key(p) === at && v.trust_level === "trusted");
  }
  const store = json(join(home, ".pi/agent/trust.json")) as Record<string, unknown>;
  for (let d = resolve(start.dir); ; d = dirname(d)) {
    const hit = Object.entries(store).find(([p, v]) => typeof v === "boolean" && key(p) === key(d));
    if (hit) return hit[1] as boolean;
    if (dirname(d) === d) return false;
  }
}

interface Copy {
  name: string;
  folder: string;
  project: boolean;
}

const copies = (root: string, project: boolean): Copy[] => {
  try {
    return readdirSync(root).filter((n) => existsSync(join(root, n, "SKILL.md"))).map((name) => ({ name, folder: join(root, name), project }));
  } catch {
    return [];
  }
};

// Whether a hide lever takes this copy out of the session.
function hidden(hide: Hide | undefined, home: string, start: Start): (c: Copy) => boolean {
  if (hide === "claude-skill-overrides") {
    const over: Record<string, unknown> = {};
    for (const f of [join(home, ".claude/settings.json"), join(start.dir, ".claude/settings.json"), join(start.dir, ".claude/settings.local.json")]) {
      Object.assign(over, json(f).skillOverrides ?? {});
    }
    return (c) => over[c.name] === "off";
  }
  if (hide === "pi-settings-filter") {
    const filter: unknown = json(join(start.dir, ".pi/settings.json")).skills;
    const off = new Set(Array.isArray(filter) ? filter.filter((e): e is string => typeof e === "string" && e.startsWith("!")).map((e) => e.slice(1)) : []);
    return (c) => c.project && off.has(c.name);
  }
  if (hide === "codex-skills-config") {
    const config = (toml(join(home, ".codex/config.toml")).skills?.config ?? []) as { path?: unknown; enabled?: unknown }[];
    const last = new Map<string, unknown>();
    for (const c of config) if (typeof c.path === "string") last.set(key(dirname(c.path)), c.enabled);
    return (c) => last.get(key(c.folder)) === false;
  }
  return () => false;
}

function servers(read: McpRead, file: string, start: Start): Record<string, Record<string, unknown>> {
  if (read === "json") return json(file).mcpServers ?? {};
  if (read === "codex") return toml(file).mcp_servers ?? {};
  const doc = json(file);
  if (read === "claude-user") return doc.mcpServers ?? {};
  const at = key(start.checkout ?? start.dir);
  const project = Object.entries((doc.projects ?? {}) as Record<string, { mcpServers?: Record<string, Record<string, unknown>> }>).find(([p]) => key(p) === at);
  return project?.[1].mcpServers ?? {};
}

export function loads(agent: AgentId, home: string, start: Start): Loaded {
  const m = MODELS[agent];
  const project = trusted(m.skills.trust, home, start);
  const listed = m.skills.manifest ? ((json(join(home, m.skills.manifest)).entries ?? []) as { path?: unknown }[]) : [];
  const userDirs = [
    ...m.skills.user.map((r) => join(home, r)),
    ...listed.flatMap((e) => (typeof e.path !== "string" ? [] : e.path.startsWith("~/") ? [join(home, e.path.slice(2))] : isAbsolute(e.path) ? [e.path] : [])),
  ];
  const all = [
    ...userDirs.flatMap((d) => copies(d, false)),
    ...(project ? m.skills.project.flatMap((r) => copies(join(start.dir, r), true)) : []),
  ];
  const off = hidden(m.skills.hide, home, start);
  const skills = new Set(all.filter((c) => !off(c)).map((c) => c.name));

  const mcp = new Set<string>();
  if (m.mcp.user) for (const [n, def] of Object.entries(servers(m.mcp.user.read, join(home, m.mcp.user.file), start))) if (def?.enabled !== false) mcp.add(n);
  const p = m.mcp.project;
  if (p && trusted(p.trust, home, start)) {
    const base = p.base === "checkout" ? (start.checkout ?? start.dir) : start.dir;
    const file = p.read === "claude-local" ? join(home, p.file) : join(base, p.file);
    // A project table merges over the user one of the same name: Codex's enabled = false and Pi's disabled = true turn it off.
    for (const [n, def] of Object.entries(servers(p.read, file, start))) {
      if (def?.enabled === false || def?.disabled === true) mcp.delete(n);
      else mcp.add(n);
    }
  }
  return { skills, mcp };
}

// `claude mcp add-json` and `claude mcp remove` as they edit ~/.claude.json: local scope keys the project by the cwd.
export const fakeClaude = (home: string): Runner => async (cmd, args, opts = {}) => {
  if (cmd !== "claude" || args[0] !== "mcp" || !["add-json", "remove"].includes(args[1]!)) return { status: 0, stdout: "", stderr: "" };
  const file = join(home, ".claude.json");
  const doc = json(file);
  const [, verb, , scope, name] = args;
  const table = scope === "user" ? (doc.mcpServers ??= {}) : (((doc.projects ??= {})[opts.cwd!] ??= {}).mcpServers ??= {});
  if (verb === "add-json") {
    if (name! in table) return { status: 1, stdout: "", stderr: "already exists" };
    table[name!] = JSON.parse(args[5]!);
  } else delete table[name!];
  writeFileSync(file, JSON.stringify(doc, null, 2));
  return { status: 0, stdout: "", stderr: "" };
};
