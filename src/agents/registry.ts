import type { Policy } from "../policy/types.js";
import { antigravity } from "./antigravity.js";
import { claude } from "./claude.js";
import { codex } from "./codex.js";
import { generic } from "./generic.js";
import { pi, piTrust } from "./pi.js";

export type RootKind = "family" | "specific";

export interface SkillRoot {
  path: string;
  kind: RootKind;
  // A JSON file whose `entries` list must name this folder for the agent to load it (src/render/skill-manifest.ts).
  manifest?: string;
}

export type ManualOnlyMarker =
  | { kind: "frontmatter"; key: string; value: string }
  | { kind: "yaml"; file: string; key: string; value: string };

// A verified per-checkout way to hide an item that is otherwise visible at user scope.
// An agent without one for a kind is demoted to per-checkout rendering for that kind instead.
// `user` holds the user-scope settings that hide a skill linked only for some checkouts everywhere else.
// shared: the repo's own settings file, read for a committed "off" but never written.
export type SkillHideLever = { kind: "claude-skill-overrides"; file: string; key: string; user: string; shared: string };
// Turns off, in one checkout, a server the repo's own .mcp.json defines.
export type McpjsonHideLever = { kind: "claude-mcpjson-disabled"; file: string; key: string; source: string };
export type McpHideLever =
  | { kind: "codex-mcp-enabled"; file: string }
  | { kind: "pi-mcp-disabled"; file: string };
// Where the agent records its own plugin or package installs, for native-mode sources.
export type NativeLever =
  | { kind: "claude-plugin"; installed: string; settings: string; marketplaces: string }
  | { kind: "codex-plugin"; config: string }
  | { kind: "pi-package"; settings: string };

// Instruction files memory sync carries: user files in the agent's own dir, project rels relative to a checkout root.
export interface InstructionFiles {
  user?: { dir: string; files: string[] };
  project: string[];
}

// Turns an installed plugin or package on or off at user scope and in a checkout's untracked settings.
export type PluginToggleLever =
  | { kind: "json-map"; user: string; checkout: string; key: string; shared?: string }
  | { kind: "codex-plugins"; user: string; checkout: string }
  | { kind: "pi-packages"; user: string; checkout: string };

// Where the agent reads managed hooks (src/hooks/managed). dialect keys the agent's table in dialects.ts and is the agent's own id.
// path is the hooks file, or the extensions folder for an agent that loads hooks as extensions.
// trust: how the agent records that the user trusts a hook, for an agent that refuses to run one it has not seen.
export interface ManagedHooksLever {
  dialect: string;
  path: string;
  trust?: { kind: "codex-hook-state"; config: string };
}

export interface AgentDef {
  id: string;
  skillRoots: { user: SkillRoot[]; project: SkillRoot[] };
  // User skill folders an earlier build linked into, so a full sync takes those links back out.
  retiredUserRoots?: string[];
  mcp: { user?: string; project?: string; format: string };
  hideRepoCopy?: { kind: string; file: string; key: string; match: string };
  skillHide?: SkillHideLever;
  mcpHide?: McpHideLever;
  mcpjsonHide?: McpjsonHideLever;
  nativeInstall?: NativeLever;
  pluginToggle?: PluginToggleLever;
  manualOnly?: ManualOnlyMarker;
  reload?: "live" | "session";
  loadsSkillsBeforeSessionHook: boolean;
  requiresProjectTrust: boolean;
  // how the agent records its own trust decision for a folder (data: dispatch key, not a closure)
  trust?: { kind: "pi-trust" };
  managedHooks?: ManagedHooksLever;
  // Where an earlier build wrote this agent's session hook, so a sync can take it back out (src/hooks/session.ts).
  hook?: { kind: string; file?: string };
  connectors?: string;
  instructions?: InstructionFiles;
}

export type Env = Record<string, string | undefined>;

export const envDir = (env: Env, name: string, fallback: string) =>
  env[name] ? env[name]!.replace(/[\\/]+$/, "") : fallback;

export const builtinAgents = (env: Env = process.env): Record<string, AgentDef> => ({
  claude: claude(env),
  pi: pi(env),
  codex: codex(env),
  antigravity: antigravity(),
  generic: generic(),
});

export const DEFAULT_ACTIVE = ["claude", "pi", "codex", "antigravity"];

export function loadRegistry(policy: Policy, env: Env = process.env): Record<string, AgentDef> {
  const builtins = builtinAgents(env);
  const reg: Record<string, AgentDef> = { ...builtins };
  for (const [id, entry] of Object.entries(policy.agents)) {
    const base = builtins[entry.extends ?? id];
    if (!base) continue;
    const def: AgentDef = structuredClone({ ...base, id });
    if (entry.connectors !== undefined) def.connectors = entry.connectors;
    if (entry.mcp?.file !== undefined) def.mcp.project = entry.mcp.file;
    if (entry.mcp?.format !== undefined) def.mcp.format = entry.mcp.format;
    if (entry.instructions !== undefined) {
      const user = entry.instructions.user ?? def.instructions?.user;
      const project = entry.instructions.project ?? def.instructions?.project ?? [];
      def.instructions = { ...(user ? { user } : {}), project };
    }
    reg[id] = def;
  }
  return reg;
}

// A folder the agent will not load project resources from, whatever enplace writes there.
export function projectTrusted(def: AgentDef, dir: string, env: Env = process.env): boolean {
  if (!def.trust) return true;
  return def.trust.kind === "pi-trust" ? piTrust(dir, env) : true;
}

export const activeAgents = (policy: Policy): string[] =>
  [...new Set([...DEFAULT_ACTIVE, ...Object.keys(policy.agents)])].sort();
