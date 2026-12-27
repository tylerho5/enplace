export const BUILTIN_AGENT_IDS = ["claude", "pi", "codex", "antigravity", "generic"] as const;

export type ItemKind = "skill" | "mcp" | "source" | "plugin" | "hook";

// The edits a command makes to an entry's reach.
export type Verb = "give" | "only" | "deny";

// One axis of a rectangle, as written: omitted or "all", a list, or { in?, except }. in null means every member.
export type Axis =
  | { kind: "all"; written: "omitted" | "all" }
  | { kind: "list"; items: string[] }
  | { kind: "except"; in: string[] | null; except: string[] };

// Agents crossed with scopes. A scope token is a repo pattern, a [groups] name, or "user".
export interface Rect {
  agents: Axis;
  repos: Axis;
}

// on: written as on = [...]; otherwise rects holds exactly one rectangle, written as the entry's own keys.
export interface Reach {
  on: boolean;
  rects: Rect[];
}

export const USER_SCOPE = "user";
export const REACH_KEYS = ["agents", "repos", "on"] as const;
// Where a repo that ships the item in tracked files keeps its own copy instead of yours.
export const REPO_COPY = "repo_copy";

// client_secret names a credential in the device store, like an env name; it never holds the value.
export interface OAuthDef {
  client_id?: string;
  callback_port?: number;
  scopes?: string[];
  client_secret?: string;
}

export interface McpDef {
  command?: string;
  args?: string[];
  url?: string;
  env?: string[];
  oauth?: OAuthDef;
  // native keys with no common model, by agent id, merged into that agent's entry only
  native?: Record<string, Record<string, unknown>>;
  skills?: string[];
  sensitive?: boolean;
}

// Native keys the common model owns in some agent's spelling, so a native table may not set them.
export const MCP_COMMON_KEYS = ["command", "args", "url", "env", "oauth", "type", "auth", "scopes"];

// The canonical events and tool classes a managed hook is written against (src/hooks/managed/dialects.ts maps them per agent).
export const HOOK_EVENTS = ["after_tool"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];
export const HOOK_DEFAULT_TIMEOUT = 10;

// command and args may hold {library}, {home} and a leading ~, which expand when the hook is rendered on a device.
export interface HookDef {
  event: HookEvent;
  // omitted: every tool
  tools?: string[];
  command: string;
  args: string[];
  timeout: number;
}

export interface SkillSettings {
  invocation?: string;
  lifecycle?: string;
  since?: string;
}

export interface AgentDef {
  extends?: string;
  connectors?: string;
  // ignore: native server names that capture skips, such as servers the agent manages itself
  mcp?: { file?: string; format?: string; ignore?: string[] };
  instructions?: { user?: { dir: string; files: string[] }; project?: string[] };
}

export interface External {
  owner?: string;
  agents: string[];
  scope?: string;
  provides: string[];
  control?: string;
}

export type SourceMode = "flat" | "native";
export const NATIVE_AGENTS = ["claude", "codex", "pi"] as const;

export interface SourceDef {
  repo: string;
  ref: string;
  // true moves pin to the head of ref on every sync that fetches the source
  follow: boolean;
  pin: string;
  skillsPath: string;
  pick?: string[];
  modes: Record<string, SourceMode>;
  native: Record<string, string>;
  adopt: boolean;
  // skills of the source left out of its reach
  exclude: string[];
  skills: string[] | null;
}

export type SourceFields = Omit<SourceDef, "skills">;

export interface Policy {
  minVersion?: string;
  skills: Record<string, SkillSettings>;
  mcp: Record<string, McpDef>;
  hook: Record<string, HookDef>;
  sources: Record<string, SourceDef>;
  agents: Record<string, AgentDef>;
  groups: Record<string, string[]>;
  // one per entry, by item id; an item with no reach is unmanaged
  reach: Record<string, Reach>;
  exports: Record<string, Record<string, string>>;
  // by item id: the cells, in repos that ship the item, that use the repo's copy
  repoCopy?: Record<string, Reach>;
  // item ids that only repos ship: a team-committed skill or a server with no command or url
  repoOnly?: string[];
  // [dashboard]: hub is the device that serves the dashboard, url is its origin as other devices reach it
  dashboard?: { hub: string; url: string };
}

export class PolicyError extends Error {
  // unknownSkill names the skill when the error is that the policy names a skill nothing provides.
  constructor(message: string, readonly location: string, readonly unknownSkill?: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export const emptyPolicy = (): Policy => ({
  skills: {}, mcp: {}, hook: {}, sources: {}, agents: {}, groups: {}, reach: {}, exports: {},
});

export function parseItemId(id: string): { kind: ItemKind; name: string } | undefined {
  const m = /^(skill|mcp|source|plugin|hook):(.+)$/.exec(id);
  return m ? { kind: m[1] as ItemKind, name: m[2]! } : undefined;
}
