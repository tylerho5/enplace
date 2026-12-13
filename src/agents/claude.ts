import { readFile } from "node:fs/promises";
import { commandMissing, type Runner } from "../exec.js";
import { hashes, type Hashes, type Servers } from "./mcpserver.js";
import { envDir, type AgentDef, type Env } from "./registry.js";

export const claude = (env: Env): AgentDef => ({
  id: "claude",
  skillRoots: {
    user: [{ path: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/skills`, kind: "family" }],
    project: [{ path: ".claude/skills", kind: "family" }],
  },
  mcp: { user: `${envDir(env, "CLAUDE_CONFIG_DIR", "~")}/.claude.json`, project: ".mcp.json", format: "claude" },
  manualOnly: { kind: "frontmatter", key: "disable-model-invocation", value: "true" },
  // skillOverrides keys the skill name; Claude merges it per name across scopes, and a checkout's "on" beats a user "off".
  skillHide: {
    kind: "claude-skill-overrides", file: ".claude/settings.local.json", key: "skillOverrides", shared: ".claude/settings.json",
    user: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/settings.json`,
  },
  // disabledMcpjsonServers in the local settings rejects a .mcp.json server even when the project settings approve it.
  mcpjsonHide: { kind: "claude-mcpjson-disabled", file: ".claude/settings.local.json", key: "disabledMcpjsonServers", source: ".mcp.json" },
  pluginToggle: {
    kind: "json-map",
    user: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/settings.json`,
    checkout: ".claude/settings.local.json",
    // the repo's own settings, read for what the team turns on but never written
    shared: ".claude/settings.json",
    key: "enabledPlugins",
  },
  reload: "live",
  loadsSkillsBeforeSessionHook: true,
  requiresProjectTrust: false,
  managedHooks: { dialect: "claude", path: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/settings.json` },
  hook: { kind: "claude-session-start", file: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/settings.json` },
  nativeInstall: {
    kind: "claude-plugin",
    installed: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/plugins/installed_plugins.json`,
    marketplaces: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/plugins/known_marketplaces.json`,
    settings: `${envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude")}/settings.json`,
  },
  instructions: {
    user: { dir: envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude"), files: ["CLAUDE.md"] },
    project: ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"],
  },
});

// Read-only: Claude rewrites ~/.claude.json while it runs, so writes go through `claude mcp`.
const projectKey = (p: string, platform: NodeJS.Platform) =>
  platform === "win32" ? p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : p;

// null: the project has no entry under a key Claude would use for it.
export function readClaudeMcp(text: string, project: string | null, platform: NodeJS.Platform = process.platform): Servers | null {
  const doc = JSON.parse(text) as { mcpServers?: object; projects?: Record<string, { mcpServers?: object }> };
  if (project === null) return (doc.mcpServers ?? {}) as Servers;
  const want = projectKey(project, platform);
  const key = Object.keys(doc.projects ?? {}).find((k) => projectKey(k, platform) === want);
  return key === undefined ? null : ((doc.projects![key]!.mcpServers ?? {}) as Servers);
}

// Unknown current state falls back to what enplace owns, so an unreadable file never turns owned servers into conflicts.
export async function claudeCurrent(config: string, project: string | null, owned: Hashes, platform?: NodeJS.Platform): Promise<Hashes> {
  try {
    const servers = readClaudeMcp(await readFile(config, "utf8"), project, platform);
    if (servers === null) return Object.keys(owned).length ? owned : {};
    return hashes(servers);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" && !Object.keys(owned).length ? {} : owned;
  }
}

export interface ClaudeOps {
  scope: "user" | "local";
  cwd: string | null;
  desired: Servers;
  set: string[];
  remove: string[];
  present: string[];
  clientSecrets?: Record<string, string>;
}

export interface ClaudeOutcome {
  set: string[];
  remove: string[];
  collide: string[];
  failed: string[];
  missing: boolean;
  // removed here and not put back: the native entry is gone but enplace still owns it
  pendingAdd: string[];
}

// Never edits ~/.claude.json: Claude rewrites it while sessions run.
export async function runClaudeMcp(run: Runner, ops: ClaudeOps): Promise<ClaudeOutcome> {
  const out: ClaudeOutcome = { set: [], remove: [], collide: [], failed: [], missing: false, pendingAdd: [] };
  const claude = (args: string[], env?: NodeJS.ProcessEnv) =>
    run("claude", ["mcp", ...args], { ...(ops.cwd ? { cwd: ops.cwd } : {}), ...(env ? { env: { ...process.env, ...env } } : {}) });
  const sc = ["-s", ops.scope];
  for (const n of ops.remove) {
    try {
      if ((await claude(["remove", ...sc, n])).status === 0) out.remove.push(n);
      else out.failed.push(n);
    } catch (e) {
      if (!commandMissing(e)) throw e;
      out.missing = true;
    }
  }
  for (const n of ops.set) {
    let removed = false;
    if (ops.present.includes(n)) {
      try {
        if ((await claude(["remove", ...sc, n])).status !== 0) {
          out.failed.push(n);
          continue;
        }
        removed = true;
      } catch (e) {
        if (!commandMissing(e)) throw e;
        out.missing = true;
        continue;
      }
    }
    try {
      // Claude reads MCP_CLIENT_SECRET instead of prompting, and stores the secret in its own credential store.
      const secret = ops.clientSecrets?.[n];
      const res = secret === undefined
        ? await claude(["add-json", ...sc, n, JSON.stringify(ops.desired[n])])
        : await claude(["add-json", ...sc, n, JSON.stringify(ops.desired[n]), "--client-secret"], { MCP_CLIENT_SECRET: secret });
      if (res.status === 0) out.set.push(n);
      else if (/already exists/i.test(res.stderr)) out.collide.push(n);
      else {
        out.failed.push(n);
        if (removed) out.pendingAdd.push(n);
      }
    } catch (e) {
      // A timeout or spawn error after the remove must still leave the entry pending, not read as a removal.
      if (!removed && !commandMissing(e)) throw e;
      if (commandMissing(e)) out.missing = true;
      else out.failed.push(n);
      if (removed) out.pendingAdd.push(n);
    }
  }
  return out;
}
