import { parse as parseToml } from "smol-toml";
import { builtinAgents } from "../agents/registry.js";
import { parseInstructionSpec } from "../memory/spec.js";
import { NAME, POLICY_FILE } from "../name.js";
import { packageVersion } from "../version.js";
import { everyScope, everywhere, reachesAgent } from "./reach.js";
import {
  BUILTIN_AGENT_IDS, HOOK_DEFAULT_TIMEOUT, HOOK_EVENTS, MCP_COMMON_KEYS, NATIVE_AGENTS, PolicyError, REACH_KEYS, REPO_COPY, USER_SCOPE, emptyPolicy,
  type AgentDef, type Axis, type HookDef, type HookEvent, type McpDef, type OAuthDef, type Policy, type Reach, type Rect, type SkillSettings, type SourceDef,
  type SourceMode,
} from "./types.js";

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
type Kind = "string" | "boolean" | "strings";
const KIND_TEXT: Record<Kind, string> = { string: "a string", boolean: "a boolean", strings: "an array of strings" };
const KIND_OK: Record<Kind, (v: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  boolean: (v) => typeof v === "boolean",
  strings: isStrings,
};

function field<K extends Kind>(
  t: Table, key: string, kind: K, loc: string, err: (l: string, m: string) => void,
): (K extends "string" ? string : K extends "boolean" ? boolean : string[]) | undefined {
  const v = t[key];
  if (v === undefined) return undefined;
  if (KIND_OK[kind](v)) return v as never;
  err(loc, `${key} must be ${KIND_TEXT[kind]}`);
  return undefined;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;
// Names that mark a credential. Shared with the repo-URL redaction in `install.ts` so a name the classifier
// knows is never printed.
export const CREDENTIAL_WORDS = ["token", "key", "secret", "password", "auth", "credential", "cookie"];
const AUTH_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$/i;

// Well-known credential prefixes. A value starting with one and carrying a body of TOKEN_BODY_MIN or more
// characters is a token; a shorter tail is more likely a package or product name (`sk-learn-mcp`).
const TOKEN_PREFIXES = ["sk-", "sk_live", "sk_test", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xox", "AKIA", "AIza"];
const TOKEN_BODY_MIN = 16;
const tokenValue = (v: string): boolean => TOKEN_PREFIXES.some((p) => v.startsWith(p) && /^[\w-]+$/.test(v) && v.length - p.length >= TOKEN_BODY_MIN);

// A URL path segment that reads as a token: a known prefix, 32 or more hex characters, or 20 or more characters
// mixing letters and digits. Letters-only names and short ids stay allowed.
const opaqueSegment = (seg: string) =>
  tokenValue(seg) || /^[0-9a-f]{32,}$/i.test(seg) || (seg.length >= 20 && /[A-Za-z]/.test(seg) && /\d/.test(seg));

// Whole-word credential names that do not end in a credential word: `--pat`, `--bearer`, `--pwd`.
const CREDENTIAL_NAME_WORDS = ["pat", "pwd", "passwd", "bearer"];

// A name is credential-marked when one of its words ends in a credential word, so `apiKey`, `x-api-key` and
// `client_secret` count and `searchKeywords`, `keystore` and `author` do not.
const CREDENTIAL_WORD_END = new RegExp(`(?:${CREDENTIAL_WORDS.join("|")}|authorization)s?$`, "i");
export const credentialName = (name: string) =>
  AUTH_HEADER.test(name) ||
  name.split(/[_.\-\s]+|(?<=[a-z0-9])(?=[A-Z])/).some((w) => CREDENTIAL_WORD_END.test(w) || CREDENTIAL_NAME_WORDS.includes(w.toLowerCase()));

// "name=value" pairs whose name is credential-marked, in a query string or a fragment.
const credentialParams = (text: string): boolean =>
  text.split(/[&;]/).some((p) => {
    const eq = p.indexOf("=");
    return eq > 0 && eq < p.length - 1 && credentialName(p.slice(0, eq));
  });

// An assignment name is a credential when its last `_`, `-` or `.` segment ends in a credential word, so
// `API_KEY` and `GITHUB_TOKEN` count and `KEYSTORE_PATH`, `AUTH_MODE` and `AUTHOR` do not.
const ASSIGNMENT_CREDENTIAL_NAME = new RegExp(`(?:${CREDENTIAL_WORDS.join("|")})$`, "i");
const assignmentName = (name: string) =>
  ASSIGNMENT_CREDENTIAL_NAME.test(name.split(/[_.-]/).pop()!) || AUTH_HEADER.test(name);

// A KEY=VALUE token: `--env API_KEY=...`, `-e GITHUB_TOKEN=...` or a positional assignment.
const assignmentCredential = (value: string): boolean => {
  const eq = value.indexOf("=");
  return eq > 0 && eq < value.length - 1 && assignmentName(value.slice(0, eq));
};

// A URL carries a credential when it has userinfo, a query string, an opaque path segment or a
// credential-bearing fragment (OAuth puts its token there).
export function urlCredential(value: string): boolean {
  if (!URL_LIKE.test(value)) return false;
  try {
    const u = new URL(value);
    const fragment = u.hash.replace(/^#/, "");
    return Boolean(u.username || u.password) || u.search.length > 1 || u.pathname.split("/").some(opaqueSegment) ||
      credentialParams(fragment) || fragment.split("/").some(opaqueSegment);
  } catch {
    return false;
  }
}

// userinfo, a query string or a fragment. A bare `git@` user on an ssh URL is the transport's login, not a secret.
export function sourceUrlCredential(url: string): boolean {
  if (!URL_LIKE.test(url)) return false;
  try {
    const u = new URL(url);
    const sshLogin = /^(git\+)?ssh:$/.test(u.protocol) && !u.password;
    return Boolean(u.password || (u.username && !sshLogin)) || u.search.length > 1 || u.hash.length > 1;
  } catch {
    return false;
  }
}

const headerCredential = (value: string): boolean => {
  const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*\S/.exec(value.trim());
  return m !== null && credentialName(m[1]!);
};

const hasText = (v: unknown): boolean =>
  typeof v === "string" ? v !== "" : Array.isArray(v) ? v.some(hasText) : isTable(v) ? Object.values(v).some(hasText) : false;

// A native key with text under a credential-named key (a header, a token, a clientSecret), or a value the url,
// header or argument checks mark.
export function nativeCredential(v: unknown): boolean {
  if (typeof v === "string") return urlCredential(v) || headerCredential(v) || assignmentCredential(v) || tokenValue(v);
  if (Array.isArray(v)) return v.every((x) => typeof x === "string") ? inlineCredential({ args: v }) : v.some(nativeCredential);
  return isTable(v) && Object.entries(v).some(([k, x]) => (credentialName(k) && hasText(x)) || nativeCredential(x));
}

// Words of a shell string or command line, quotes removed.
const words = (text: string): string[] => (text.match(/(?:"[^"]*"|'[^']*'|\S)+/g) ?? []).map((w) => w.replace(/^([^\s"'=]+=)?(["'])(.*)\2$/, "$1$3"));
const wordsSplitAtQuotes = (text: string): string[] => (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
const wordSplits = (text: string): string[][] => [words(text), wordsSplitAtQuotes(text)];

function argsCredential(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const m = /^--?([\w.-]+)(?:=(.*))?$/.exec(a);
    if (m) {
      const value = m[2] !== undefined ? m[2] : i + 1 < args.length && !args[i + 1]!.startsWith("-") ? args[i + 1] : undefined;
      if (value && credentialName(m[1]!)) return true;
      // the loop reads a separate value as the next argument, so an attached one gets the same checks here
      if (m[2] && argsCredential([m[2]])) return true;
      continue;
    }
    if (headerCredential(a) || urlCredential(a) || assignmentCredential(a) || tokenValue(a)) return true;
    // a shell string such as `-c "server --token ..."` carries its own flags and assignments
    if (/\s/.test(a) && wordSplits(a).some((inner) => inner.length > 1 && argsCredential(inner))) return true;
  }
  return false;
}

// A credential a hand edit or another device could bring into the synced policy. The command line is read like
// the args: a leading `NAME=value` is an env assignment and a flag after the program is a flag.
export function inlineCredential(def: { url?: string; args?: string[]; command?: string }): boolean {
  if (def.url && urlCredential(def.url)) return true;
  if (def.command && wordSplits(def.command).some(argsCredential)) return true;
  return argsCredential(def.args ?? []);
}
const ABSOLUTE = /^(\/[^/\s]+\/|[A-Za-z]:[\\/]|~([\\/]|$)|\\\\[^\\]+\\)/;
export const isAbsolutePath = (v: string): boolean => {
  if (URL_LIKE.test(v)) return false;
  if (ABSOLUTE.test(v)) return true;
  const eq = v.indexOf("=");
  return eq > 0 && isAbsolutePath(v.slice(eq + 1));
};

// A TOML parser message quotes the offending lines, which may hold a credential; keep the line number only
// (the same rule as `parseTomlText` for native files).
const tomlError = (e: unknown): string => {
  const line = (e as { line?: unknown }).line;
  return `invalid TOML${typeof line === "number" ? ` (line ${line})` : ""}`;
};

// The keys each table accepts, one constant per table. checkKeys rejects every other key.
const REACH_AND_COPY = [...REACH_KEYS, REPO_COPY];
const POLICY_KEYS = ["min_version", "groups", "skills", "mcp", "hook", "plugins", "agents", "exports", "dashboard", "sources"];
// Accepted but not listed: [external] is what an older build wrote and sync removes; the others have their own error.
const POLICY_HIDDEN_KEYS = ["external", "rule", "targets", "bundles"];
const SKILL_KEYS = ["invocation", "lifecycle", "since", ...REACH_AND_COPY];
const MCP_KEYS = ["command", "args", "url", "env", "sensitive", "skills", "oauth", "native", ...REACH_AND_COPY];
const PLUGIN_KEYS = REACH_AND_COPY;
const SOURCE_KEYS = ["repo", "ref", "follow", "pin", "skills_path", "pick", "exclude", "modes", "native", "adopt", ...REACH_AND_COPY];
const RECT_KEYS = ["agents", "repos"];
const OAUTH_KEYS = ["client_id", "callback_port", "scopes", "client_secret"];
const DASHBOARD_KEYS = ["hub", "url"];
const AGENT_KEYS = ["extends", "connectors", "mcp", "instructions"];
const AGENT_MCP_KEYS = ["file", "format", "ignore"];

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row.push(Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = row;
  }
  return prev[b.length]!;
}

const MAX_TYPO_DISTANCE = 2;

// One error per key the table does not accept, at the key's location. loc is the table's own location, "" for the top level.
function checkKeys(t: Table, allowed: readonly string[], loc: string, err: (l: string, m: string) => void, hidden: readonly string[] = []): void {
  for (const key of Object.keys(t)) {
    if (allowed.includes(key) || hidden.includes(key)) continue;
    const near = allowed.map((k) => [k, editDistance(key, k)] as const).filter(([, d]) => d <= MAX_TYPO_DISTANCE).sort((x, y) => x[1] - y[1])[0];
    err(loc ? `${loc}.${key}` : key, `unknown key ${key} in ${loc || "the top level"}; allowed keys: ${allowed.join(", ")}${near ? `; did you mean ${near[0]}?` : ""}`);
  }
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const versionParts = (v: string) => (VERSION.exec(v) ?? /^(\d+)\.(\d+)\.(\d+)/.exec(v))?.slice(1).map(Number);

// min_version is read before anything else, so a policy written for a newer build reports one error instead of a pile of unknown keys.
function checkMinVersion(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  const need = typeof v === "string" && VERSION.test(v) ? versionParts(v) : undefined;
  if (!need) return `min_version must be a version string such as "1.2.3"`;
  const running = packageVersion();
  const have = versionParts(running) ?? [0, 0, 0];
  const lower = [0, 1, 2].map((i) => Math.sign(have[i]! - need[i]!)).find((d) => d !== 0) === -1;
  return lower ? `the policy needs ${NAME} ${v as string} or later, this device runs ${running}; update ${NAME} on this device` : undefined;
}

const SOURCE_ALIAS = /^[a-z0-9][a-z0-9-]*$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const NATIVE_TEXT = NATIVE_AGENTS.join(", ");
const isNativeAgent = (a: string) => (NATIVE_AGENTS as readonly string[]).includes(a);

function readSource(
  alias: string, v: unknown, policy: Policy, sourceSkills: Record<string, string[] | null>, report: (l: string, m: string) => void,
): SourceDef | undefined {
  const loc = `sources.${alias}`;
  if (!SOURCE_ALIAS.test(alias)) { report(loc, "alias must be lowercase letters, digits and hyphens"); return undefined; }
  if (!isTable(v)) { report(loc, "expected a table"); return undefined; }
  let bad = false;
  const err = (l: string, m: string) => { bad = true; report(l, m); };
  checkKeys(v, SOURCE_KEYS, loc, err);

  const repo = field(v, "repo", "string", loc, err);
  if (v.repo === undefined) err(loc, "repo is required");
  else if (repo !== undefined && sourceUrlCredential(repo)) err(loc, "repo carries a credential; use the device's git authentication instead");
  const ref = field(v, "ref", "string", loc, err) ?? "main";
  const follow = field(v, "follow", "boolean", loc, err) ?? false;
  const pin = field(v, "pin", "string", loc, err);
  if (v.pin === undefined) err(loc, "pin is required");
  else if (pin !== undefined && !FULL_SHA.test(pin)) err(loc, "pin must be a full commit sha (40 hex characters)");
  const skillsPath = field(v, "skills_path", "string", loc, err) ?? "skills";
  if (/^([\\/]|[A-Za-z]:)/.test(skillsPath) || skillsPath.split(/[\\/]/).includes("..")) {
    err(loc, "skills_path must be a relative path inside the repo");
  }
  const pick = field(v, "pick", "strings", loc, err);
  const exclude = field(v, "exclude", "strings", loc, err) ?? [];
  const adopt = field(v, "adopt", "boolean", loc, err) ?? false;

  const knownAgents = new Set([...BUILTIN_AGENT_IDS.filter((a) => a !== "generic"), ...Object.keys(policy.agents)]);
  const modes: Record<string, SourceMode> = {};
  if (v.modes !== undefined) {
    if (!isTable(v.modes)) err(loc, "modes must be a table of agent = flat or native");
    else {
      for (const [agent, mode] of Object.entries(v.modes)) {
        if (mode !== "flat" && mode !== "native") err(loc, `mode for ${agent} must be flat or native`);
        else if (mode === "native" && !isNativeAgent(agent)) err(loc, `native mode is only available for ${NATIVE_TEXT}, not ${agent}`);
        else if (!knownAgents.has(agent)) err(loc, `unknown agent "${agent}" in modes`);
        else modes[agent] = mode;
      }
    }
  }
  const native: Record<string, string> = {};
  if (v.native !== undefined) {
    if (!isTable(v.native) || !Object.values(v.native).every((x) => typeof x === "string")) {
      err(loc, "native must be a table of agent = id");
    } else {
      for (const [agent, id] of Object.entries(v.native) as [string, string][]) {
        if (!isNativeAgent(agent)) err(loc, `native ids exist only for ${NATIVE_TEXT}, not ${agent}`);
        else native[agent] = id;
      }
    }
  }
  if (bad) return undefined;

  const def: SourceDef = {
    repo: repo!, ref, follow, pin: pin!, skillsPath, modes, native, adopt, exclude,
    skills: alias in sourceSkills ? sourceSkills[alias]! : pick ?? null,
  };
  if (pick !== undefined) def.pick = pick;
  return def;
}

// Native modes exist only for built-in agents, so their registry entries decide which can toggle a plugin per checkout.
const pluginToggleAgents = (): ReadonlySet<string> =>
  new Set(Object.values(builtinAgents()).filter((d) => d.pluginToggle).map((d) => d.id));

export function parsePolicy(
  text: string, libraryNames: string[], sourceSkills: Record<string, string[] | null> = {},
  pluginToggles: ReadonlySet<string> = pluginToggleAgents(),
  // skills a committed devices/*.toml records as shipped by some repo
  repoSkills: string[] = [],
): { policy: Policy; errors: PolicyError[] } {
  const policy = emptyPolicy();
  const errors: PolicyError[] = [];
  const err = (location: string, message: string) => errors.push(new PolicyError(message, location));

  let doc: Table;
  try {
    doc = parseToml(text) as Table;
  } catch (e) {
    err(POLICY_FILE, tomlError(e));
    return { policy, errors };
  }

  const tooOld = checkMinVersion(doc.min_version);
  if (tooOld) {
    err("min_version", tooOld);
    return { policy, errors };
  }
  if (doc.min_version !== undefined) policy.minVersion = doc.min_version as string;

  checkKeys(doc, POLICY_KEYS, "", err, POLICY_HIDDEN_KEYS);
  checkPaths(doc, "", err);
  const library = new Set(libraryNames);
  const repoCopy = (v: Table, loc: string, item: string, why: string | null) => {
    if (v[REPO_COPY] === undefined) return;
    if (why) { err(loc, `${REPO_COPY} does not apply to ${why}: there is no copy of yours to choose between`); return; }
    if (!isTable(v[REPO_COPY])) { err(`${loc}.${REPO_COPY}`, "expected an inline table with agents and repos, or on"); return; }
    checkKeys(v[REPO_COPY] as Table, REACH_KEYS, `${loc}.${REPO_COPY}`, err);
    const r = readReach(v[REPO_COPY] as Table, `${loc}.${REPO_COPY}`, policy.groups, err);
    if (r) (policy.repoCopy ??= {})[item] = r;
  };

  const tableOf = (key: string) => {
    const v = doc[key];
    if (v === undefined) return {};
    if (!isTable(v)) { err(key, `[${key}] must be a table`); return {}; }
    return v;
  };

  for (const key of ["rule", "targets", "bundles"]) {
    if (doc[key] === undefined) continue;
    const what = key === "rule" ? "[[rule]] tables are" : `[${key}] is`;
    err(key === "rule" ? "[[rule]]" : `[${key}]`, `${what} not part of the policy; give each item one entry with agents and repos keys`);
  }

  for (const [name, v] of Object.entries(tableOf("groups"))) {
    const loc = `groups.${name}`;
    if (!isStrings(v)) { err(loc, "expected an array of repo patterns"); continue; }
    const bare = v.find(bareName);
    if (bare !== undefined) { err(loc, `${bare} is not a repo pattern; a group holds full identities such as github.com/owner/name, or globs`); continue; }
    const odd = v.find(oddGlob);
    if (odd !== undefined) { err(loc, oddGlobMessage(odd)); continue; }
    policy.groups[name] = v;
  }

  for (const [name, v] of Object.entries(tableOf("skills"))) {
    const loc = `skills.${name}`;
    if (!isTable(v)) { err(loc, "expected an inline table"); continue; }
    checkKeys(v, SKILL_KEYS, loc, err);
    const s: SkillSettings = {};
    for (const k of ["invocation", "lifecycle", "since"] as const) {
      const x = field(v, k, "string", loc, err);
      if (x !== undefined) s[k] = x;
    }
    policy.skills[name] = s;
    if (s.lifecycle === "retired") {
      repoCopy(v, loc, `skill:${name}`, "a retired skill");
      const keys = REACH_KEYS.filter((k) => v[k] !== undefined);
      if (keys.length) err(loc, `a retired skill takes no ${keys.join(" or ")}; remove ${keys.length === 1 ? "it" : "them"} or bring the skill back`);
      policy.reach[`skill:${name}`] = everywhere();
      continue;
    }
    const reach = readReach(v, loc, policy.groups, err);
    if (reach) policy.reach[`skill:${name}`] = reach;
    repoCopy(v, loc, `skill:${name}`, null);
  }

  for (const [name, v] of Object.entries(tableOf("mcp"))) {
    const loc = `mcp.${name}`;
    if (!isTable(v)) { err(loc, "expected a table"); continue; }
    checkKeys(v, MCP_KEYS, loc, err);
    const d: McpDef = {};
    const command = field(v, "command", "string", loc, err);
    const url = field(v, "url", "string", loc, err);
    const sensitive = field(v, "sensitive", "boolean", loc, err);
    const args = field(v, "args", "strings", loc, err);
    const skills = field(v, "skills", "strings", loc, err);
    if (command !== undefined) d.command = command;
    if (url !== undefined) d.url = url;
    if (sensitive !== undefined) d.sensitive = sensitive;
    if (args !== undefined) d.args = args;
    if (skills !== undefined) d.skills = skills;
    if (v.env !== undefined) {
      if (isStrings(v.env) && v.env.every((n) => ENV_NAME.test(n))) d.env = v.env;
      else err(loc, "env must be an array of environment variable names, never values");
    }
    if (v.oauth !== undefined) {
      const o = readOAuth(v.oauth, `${loc}.oauth`, err);
      if (o) d.oauth = o;
      if (url === undefined) err(loc, "oauth applies only to url servers");
    }
    if (v.native !== undefined) {
      const n = readNative(v.native, `${loc}.native`, err);
      if (n) d.native = n;
    }
    if (inlineCredential(d)) err(loc, "contains a credential value; reference it through an env var name instead");
    policy.mcp[name] = d;
    const repoDefined = command === undefined && url === undefined;
    if (repoDefined) (policy.repoOnly ??= []).push(`mcp:${name}`);
    repoCopy(v, loc, `mcp:${name}`, repoDefined ? "a server only repos define" : null);
    const reach = readReach(v, loc, policy.groups, err);
    if (!reach) continue;
    if (sensitive && reach.rects.some((r) => !(r.agents.kind === "list" && !r.agents.items.length) && wideRepos(r.repos, policy.groups))) {
      err(loc, `sensitive server mcp:${name} cannot reach every repo; list its repos, or use an in = [...] form`);
      continue;
    }
    policy.reach[`mcp:${name}`] = reach;
  }

  for (const [name, v] of Object.entries(tableOf("hook"))) {
    const loc = `hook.${name}`;
    const def = readHook(name, v, loc, err);
    if (!def) continue;
    const reach = readReach(v as Table, loc, policy.groups, err);
    if (!reach) continue;
    if (reach.rects.some((r) => userOnlyViolation(r.repos))) {
      err(loc, "hook_repo_scope: a hook reaches user scope only; drop repos, or write repos = [\"user\"]");
      continue;
    }
    policy.hook[name] = def;
    policy.reach[`hook:${name}`] = reach;
  }

  const plugins = tableOf("plugins");
  for (const [name, v] of Object.entries(plugins)) {
    const loc = `plugins.${name}`;
    if (!isTable(v)) { err(loc, "expected an inline table"); continue; }
    checkKeys(v, PLUGIN_KEYS, loc, err);
    const at = name.lastIndexOf("@");
    if (at > 0 && name.slice(0, at) in plugins) {
      err(loc, `plugin ${name.slice(0, at)} is named both plain and with its marketplace; keep one entry`);
      continue;
    }
    const reach = readReach(v, loc, policy.groups, err);
    if (reach) policy.reach[`plugin:${name}`] = reach;
  }

  for (const [name, v] of Object.entries(tableOf("agents"))) {
    const loc = `agents.${name}`;
    if (!isTable(v)) { err(loc, "expected a table"); continue; }
    checkKeys(v, AGENT_KEYS, loc, err);
    const { mcp, instructions } = v;
    const a: AgentDef = {};
    const ext = field(v, "extends", "string", loc, err);
    const connectors = field(v, "connectors", "string", loc, err);
    if (ext !== undefined) a.extends = ext;
    if (connectors !== undefined) a.connectors = connectors;
    if (mcp !== undefined) {
      if (isTable(mcp)) {
        checkKeys(mcp, AGENT_MCP_KEYS, `${loc}.mcp`, err);
        a.mcp = {};
        const file = field(mcp, "file", "string", `${loc}.mcp`, err);
        const format = field(mcp, "format", "string", `${loc}.mcp`, err);
        const ignore = field(mcp, "ignore", "strings", `${loc}.mcp`, err);
        if (file !== undefined) a.mcp.file = file;
        if (format !== undefined) a.mcp.format = format;
        if (ignore !== undefined) a.mcp.ignore = ignore;
      } else err(loc, "mcp must be a table");
    }
    if (instructions !== undefined) {
      try {
        const parsed = parseInstructionSpec(name, instructions, false);
        a.instructions = {
          ...(parsed.user ? { user: parsed.user } : {}),
          ...(parsed.project ? { project: parsed.project } : {}),
        };
      } catch (e) {
        err(`${loc}.instructions`, (e as Error).message);
      }
    }
    if (!a.extends && !(BUILTIN_AGENT_IDS as readonly string[]).includes(name)) {
      err(loc, `unknown agent "${name}"; set extends = "generic" to define a new one`);
    }
    policy.agents[name] = a;
  }

  const agentIds = new Set<string>([...BUILTIN_AGENT_IDS, ...Object.keys(policy.agents)]);
  for (const [name, d] of Object.entries(policy.mcp)) {
    for (const a of Object.keys(d.native ?? {})) if (!agentIds.has(a)) err(`mcp.${name}.native`, `unknown agent "${a}"`);
  }

  for (const [name, v] of Object.entries(tableOf("exports"))) {
    if (!isTable(v) || !Object.values(v).every((x) => typeof x === "string")) {
      err(`exports.${name}`, "expected a table of skill = mode");
      continue;
    }
    policy.exports[name] = v as Record<string, string>;
  }

  if (doc.dashboard !== undefined) {
    const d = readDashboard(doc.dashboard, err);
    if (d) policy.dashboard = d;
  }

  for (const [alias, v] of Object.entries(tableOf("sources"))) {
    const def = readSource(alias, v, policy, sourceSkills, err);
    if (!def) continue;
    const loc = `sources.${alias}`;
    const reach = readReach(v as Table, loc, policy.groups, err);
    if (!reach || !checkNative(alias, def, reach, pluginToggles, loc, err)) continue;
    const stray = def.skills === null ? [] : def.exclude.filter((s) => !def.skills!.includes(s));
    if (stray.length) { err(loc, `exclude names ${stray.join(", ")}, which source:${alias} does not provide`); continue; }
    policy.sources[alias] = def;
    policy.reach[`source:${alias}`] = reach;
  }

  const sourceKnown = (name: string) => Object.values(policy.sources).some((d) => d.skills === null || d.skills.includes(name));
  const shipped = new Set(repoSkills);
  for (const [name, s] of Object.entries(policy.skills)) {
    if (s.lifecycle === "retired" || name.includes(":") || library.has(name) || sourceKnown(name)) continue;
    if (shipped.has(name)) {
      (policy.repoOnly ??= []).push(`skill:${name}`);
      if (policy.repoCopy?.[`skill:${name}`]) {
        delete policy.repoCopy[`skill:${name}`];
        err(`skills.${name}`, `${REPO_COPY} does not apply to a skill only repos ship: there is no copy of yours to choose between`);
      }
      continue;
    }
    errors.push(new PolicyError(`unknown skill ${name}; it is not in the library or any source`, `skills.${name}`, name));
  }
  for (const [family, kind] of [["plugins", "a plugin"], ["sources", "a source"]] as const) {
    for (const [name, v] of Object.entries(tableOf(family))) if (isTable(v)) repoCopy(v, `${family}.${name}`, "", kind);
  }

  return { policy, errors };
}

const HOOK_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const HOOK_KEYS = ["event", "tools", "command", "args", "timeout", ...REACH_KEYS];

// A repos axis that names anything but user scope.
const userOnlyViolation = (a: Axis): boolean =>
  a.kind === "list" ? a.items.some((t) => t !== USER_SCOPE) : a.kind === "except" ? [...(a.in ?? []), ...a.except].some((t) => t !== USER_SCOPE) : false;

function readHook(name: string, v: unknown, loc: string, err: (l: string, m: string) => void): HookDef | undefined {
  if (!HOOK_NAME.test(name)) { err(loc, "name must be letters, digits, hyphens and underscores"); return undefined; }
  if (!isTable(v)) { err(loc, "expected a table"); return undefined; }
  let bad = false;
  const fail = (l: string, m: string) => { bad = true; err(l, m); };
  for (const k of Object.keys(v).filter((k) => !HOOK_KEYS.includes(k))) fail(loc, `unknown key ${k}; a hook takes event, tools, command, args, timeout and reach keys`);
  const event = field(v, "event", "string", loc, fail);
  if (v.event === undefined) fail(loc, `event is required; use ${HOOK_EVENTS.join(" or ")}`);
  else if (event !== undefined && !(HOOK_EVENTS as readonly string[]).includes(event)) fail(loc, `unknown event "${event}"; use ${HOOK_EVENTS.join(" or ")}`);
  const command = field(v, "command", "string", loc, fail);
  if (v.command === undefined) fail(loc, "command is required");
  else if (command === "") fail(loc, "command must not be empty");
  const args = field(v, "args", "strings", loc, fail) ?? [];
  const tools = field(v, "tools", "strings", loc, fail);
  if (tools?.some((t) => t === "")) fail(loc, "tools must not hold an empty name");
  let timeout = HOOK_DEFAULT_TIMEOUT;
  if (v.timeout !== undefined) {
    if (Number.isInteger(v.timeout) && (v.timeout as number) > 0) timeout = v.timeout as number;
    else fail(loc, "timeout must be a whole number of seconds above zero");
  }
  if (command !== undefined && inlineCredential({ command, args })) fail(loc, "contains a credential value; reference it through an env var name instead");
  if (bad) return undefined;
  return { event: event as HookEvent, ...(tools ? { tools } : {}), command: command!, args, timeout };
}

const bareName = (t: string) => t !== USER_SCOPE && !t.includes("/") && !t.includes("*");

// Overlap and containment in reach.ts assume a repo glob has its one * at the end, or is the bare "*".
const oddGlob = (t: string) => t !== "*" && t.includes("*") && !(t.endsWith("*") && !t.slice(0, -1).includes("*"));
const oddGlobMessage = (t: string) => `repo pattern "${t}" has a * that is not a single trailing one; only a trailing * is supported, as in github.com/owner/*`;

// Every repo, or every repo but some: the reach a sensitive server may not have.
const wideRepos = (a: Axis, groups: Record<string, string[]>) => {
  const isStar = (t: string) => t.trim() === "*";
  const star = (xs: string[] | null) => xs === null || xs.some((t) => isStar(t) || (groups[t] ?? []).some(isStar));
  return a.kind === "all" || (a.kind === "except" ? star(a.in) : star(a.items) && a.items.length > 0);
};

// The device that serves the dashboard and the address other devices open it at.
function readDashboard(v: unknown, err: (l: string, m: string) => void): Policy["dashboard"] {
  if (!isTable(v)) { err("dashboard", "[dashboard] must be a table"); return undefined; }
  checkKeys(v, DASHBOARD_KEYS, "dashboard", err);
  const hub = field(v, "hub", "string", "dashboard", err);
  const url = field(v, "url", "string", "dashboard", err);
  if (hub === undefined || url === undefined) { err("dashboard", "[dashboard] needs hub, a device name, and url, where other devices open it"); return undefined; }
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    // reported below
  }
  if (!u || u.protocol !== "http:" || !u.port || u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
    err("dashboard.url", "url must be http://<host>:<port>, with no path, user or token");
    return undefined;
  }
  return { hub, url: u.origin };
}

function readAxis(v: unknown, loc: string, key: "agents" | "repos", err: (l: string, m: string) => void): Axis | undefined {
  if (v === undefined) return { kind: "all", written: "omitted" };
  if (v === "all") return { kind: "all", written: "all" };
  if (isStrings(v)) return { kind: "list", items: v };
  if (isTable(v) && Object.keys(v).every((k) => k === "in" || k === "except") && (v.in !== undefined || v.except !== undefined)) {
    const except = v.except ?? [];
    if ((v.in === undefined || isStrings(v.in)) && isStrings(except)) return { kind: "except", in: v.in === undefined ? null : v.in, except };
  }
  err(loc, `${key} must be "all", an array, or a table of in and except arrays`);
  return undefined;
}

function readRect(t: Table, loc: string, groups: Record<string, string[]>, err: (l: string, m: string) => void): Rect | undefined {
  const agents = readAxis(t.agents, loc, "agents", err);
  const repos = readAxis(t.repos, loc, "repos", err);
  if (!agents || !repos) return undefined;
  const tokens = repos.kind === "list" ? repos.items : repos.kind === "except" ? [...(repos.in ?? []), ...repos.except] : [];
  const odd = tokens.find(oddGlob);
  if (odd !== undefined) {
    err(loc, oddGlobMessage(odd));
    return undefined;
  }
  const bare = tokens.find((x) => bareName(x) && !groups[x]);
  if (bare !== undefined) {
    err(loc, `repos names "${bare}", which is neither a repo identity such as github.com/owner/${bare} nor a key in [groups]`);
    return undefined;
  }
  return { agents, repos };
}

// An entry's reach: its own agents and repos keys, or a union of rectangles under on.
export function readReach(v: Table, loc: string, groups: Record<string, string[]>, err: (l: string, m: string) => void): Reach | undefined {
  if (v.on === undefined) {
    const r = readRect(v, loc, groups, err);
    return r && { on: false, rects: [r] };
  }
  if (v.agents !== undefined || v.repos !== undefined) { err(loc, "use on, or agents and repos, not both"); return undefined; }
  if (!Array.isArray(v.on) || !v.on.every(isTable)) { err(loc, "on must be an array of tables with agents and repos"); return undefined; }
  const rects: Rect[] = [];
  for (const [i, t] of (v.on as Table[]).entries()) {
    checkKeys(t, RECT_KEYS, `${loc}.on[${i}]`, err);
    const r = readRect(t, `${loc}.on[${i}]`, groups, err);
    if (!r) return undefined;
    rects.push(r);
  }
  return { on: true, rects };
}

function readNative(v: unknown, loc: string, err: (l: string, m: string) => void): McpDef["native"] {
  if (!isTable(v) || !Object.values(v).every(isTable)) { err(loc, "native must be a table of agent tables"); return undefined; }
  let ok = true;
  for (const [agent, t] of Object.entries(v) as [string, Table][]) {
    const clash = Object.keys(t).filter((k) => MCP_COMMON_KEYS.includes(k)).sort();
    if (clash.length) {
      ok = false;
      err(`${loc}.${agent}`, `${clash.join(", ")} ${clash.length === 1 ? "is a common field" : "are common fields"}; set ${clash.length === 1 ? "it" : "them"} on the server itself`);
    }
    if (nativeCredential(Object.fromEntries(Object.entries(t).filter(([k]) => !clash.includes(k))))) {
      ok = false;
      err(`${loc}.${agent}`, "contains a credential value; reference it through an env var name instead");
    }
  }
  return ok ? (v as McpDef["native"]) : undefined;
}

function readOAuth(v: unknown, loc: string, err: (l: string, m: string) => void): OAuthDef | undefined {
  if (!isTable(v)) { err(loc, "oauth must be a table"); return undefined; }
  const o: OAuthDef = {};
  checkKeys(v, OAUTH_KEYS, loc, err);
  const id = field(v, "client_id", "string", loc, err);
  const scopes = field(v, "scopes", "strings", loc, err);
  if (id !== undefined) o.client_id = id;
  if (scopes !== undefined) o.scopes = scopes;
  const port = v.callback_port;
  if (port !== undefined) {
    if (Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536) o.callback_port = port as number;
    else err(loc, "callback_port must be a port number");
  }
  if (v.client_secret !== undefined) {
    if (typeof v.client_secret === "string" && ENV_NAME.test(v.client_secret)) o.client_secret = v.client_secret;
    else err(loc, "client_secret must be the name of a stored credential, never its value");
  }
  return o;
}

// A native source is delivered by the agent's own install: its skills cannot be excluded one by one, and a reach
// that narrows it by repo needs the agent's plugin toggle.
function checkNative(
  alias: string, def: SourceDef, reach: Reach, pluginToggles: ReadonlySet<string>, loc: string, err: (l: string, m: string) => void,
): boolean {
  const natives = Object.keys(def.modes).filter((a) => def.modes[a] === "native");
  if (def.exclude.length && natives.length) {
    err(loc, `source:${alias} is delivered natively in ${natives[0]}, so exclude cannot narrow it; switch ${natives[0]} to flat mode for per-skill control`);
    return false;
  }
  const narrowed = natives.find((a) => !pluginToggles.has(a) && reachesAgent(reach, a) && !everyScope(reach, a));
  if (narrowed) {
    err(loc, `source:${alias} is delivered natively in ${narrowed}, so its reach cannot narrow it by repo; switch ${narrowed} to flat mode for per-repo control`);
    return false;
  }
  return true;
}

function checkPaths(v: unknown, loc: string, err: (l: string, m: string) => void): void {
  if (typeof v === "string") {
    if (isAbsolutePath(v)) err(loc, `absolute path "${v}"; use {home}/... instead`);
  } else if (Array.isArray(v)) {
    v.forEach((x) => checkPaths(x, loc, err));
  } else if (isTable(v)) {
    for (const [k, x] of Object.entries(v)) checkPaths(x, loc ? `${loc}.${k}` : k, err);
  }
}
