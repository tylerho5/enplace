import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { Hashes, NativeServer, Servers } from "./agents/mcpserver.js";
import { canon, mapStrings, safeMessage, serverHash } from "./agents/mcpserver.js";
import { captureOAuth, oauthKeys, projectOAuth } from "./agents/oauth.js";
import { PLUGINS_PART, repairCodexRegion } from "./agents/codex.js";
import { editFile } from "./fsedit.js";
import { readOwned } from "./render/overrides.js";
import { activeAgents, loadRegistry, type Env } from "./agents/registry.js";
import { discoverCheckouts, listLibrary, type Checkout, type Device } from "./device.js";
import { repoSkillNames } from "./inventory.js";
import { NAME, POLICY_FILE } from "./name.js";
import { agentLabel, type Change, type Effect, type NeedsYou } from "./output.js";
import { defineItem, setReach } from "./policy/edit.js";
import { describeReach, everywhere, give, sameReach, type Target } from "./policy/reach.js";
import { isAbsolutePath, inlineCredential, nativeCredential, parsePolicy, urlCredential } from "./policy/parse.js";
import { entryRef, entryText, visible } from "./policy/resolve.js";
import { MCP_COMMON_KEYS, type McpDef, type Policy } from "./policy/types.js";
import { trackedPaths } from "./worktrees.js";
import { getSecret as readSecret, SecretLocked, setSecret as storeSecret, UNLOCK_ADVICE } from "./secrets.js";
import type { State } from "./state.js";
import { hiddenAt, ownedAt, pendingAddAt, removedAt, setOwned, setPendingAdd, setRemoved, stampKey, surfaces, type McpFormat, type Surface } from "./surfaces.js";
import { sourceSkillNames } from "./sources/catalog.js";

export interface Conflict {
  reason_code: "definition_conflict" | "managed_field_changed";
  item: string;
  agent: string;
  scope: string;
  field: string;
  policy_source: string;
  harness_source: string;
  policy_value: string;
  harness_value: string;
  action: string;
}

export interface CaptureOptions {
  state: State;
  env?: Env;
  checkouts?: Checkout[];
  libraryNames?: string[];
  getSecret?: (name: string) => Promise<string | null>;
  setSecret?: (name: string, value: string) => Promise<unknown>;
  repairCodexRegion?: boolean;
}

export interface CaptureResult {
  text: string;
  changes: Change[];
  effects: Effect[];
  conflicts: Conflict[];
  needsYou: NeedsYou[];
  refused: boolean;
}

const KNOWN = ["type", "command", "args", "url", "env"];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FIELDS = ["command", "args", "url", "env", "oauth", "native"] as const;

type Mapped = { def: McpDef; secrets: [string, string][] } | { code: string; why: string };

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
// TOML has no null, so a native value holding one cannot round-trip through the policy.
const tomlValue = (v: unknown): boolean =>
  v !== null && v !== undefined && (typeof v !== "object" || Object.values(v as object).every(tomlValue));
const strings = (v: unknown): string[] => {
  const out: string[] = [];
  mapStrings(v, (s) => (out.push(s), s));
  return out;
};

const WIN_PATH = /^[A-Za-z]:[\\/]/;
const RELATIVE = /^\.\.?[\\/]/;
const slash = (p: string) => (p.includes("\\") ? p.replace(/\\/g, "/") : p);

function toHome(v: string, home: string): string {
  if (/^~([\\/]|$)/.test(v)) return `{home}${slash(v.slice(1))}`;
  const h = slash(home);
  const p = slash(v);
  const fold = WIN_PATH.test(home) || process.platform === "win32";
  const cmp = fold ? p.toLowerCase() : p;
  const base = fold ? h.toLowerCase() : h;
  if (cmp === base || (cmp.startsWith(base) && cmp[base.length] === "/")) return `{home}${p.slice(h.length)}`;
  const eq = v.indexOf("=");
  return eq > 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v.slice(0, eq + 1) + toHome(v.slice(eq + 1), home) : v;
}

export function inlineSecret(url: string | undefined, args: string[], command?: string): boolean {
  return inlineCredential({ url, args, command });
}

// The credential name capture stores a native client secret under, unless the policy already names one.
export const clientSecretName = (server: string) => {
  const base = `${server.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")}_CLIENT_SECRET`;
  return /^[A-Z_]/.test(base) ? base : `MCP_${base}`;
};

export interface DefOptions {
  format?: McpFormat;
  // the agent whose entry this is: keys with no common model go under native.<agent>
  agent?: string;
  server?: string;
  // the policy's name for this server's client secret, kept so a capture does not rename it
  secretName?: string;
}

export function toDef(n: NativeServer, home: string, opts: DefOptions = {}): Mapped {
  const spec = opts.format?.oauth;
  const known = new Set([...KNOWN, ...oauthKeys(spec)]);
  const native = Object.fromEntries(Object.entries(n).filter(([k]) => !known.has(k) && !MCP_COMMON_KEYS.includes(k)));
  const extra = Object.keys(n).filter((k) => !known.has(k) && (!opts.agent || !(k in native) || !tomlValue(n[k])));
  const { type, command, args = [], url, env = {} } = n as Record<string, unknown>;
  const envOk = typeof env === "object" && env !== null && !Array.isArray(env) &&
    Object.entries(env).every(([k, v]) => ENV_NAME.test(k) && typeof v === "string");
  if (extra.length || (type !== undefined && type !== "stdio" && type !== "http") || !isStrings(args) || !envOk ||
    (command !== undefined && typeof command !== "string") || (url !== undefined && typeof url !== "string") || (!command && !url)) {
    const why = extra.length ? `fields ${NAME} cannot store (${extra.sort().join(", ")})` : "a shape other than command/args/url/env";
    return { code: "capture_unsupported", why };
  }
  if (inlineCredential({ url: url as string | undefined, args, command: command as string | undefined })) return { code: "capture_secret_inline", why: "a credential in its command, url or args" };
  if (nativeCredential(native)) return { code: "capture_secret_inline", why: "a credential in its native settings" };
  const auth = captureOAuth(spec, n);
  if ("why" in auth) return { code: "capture_unsupported", why: auth.why };
  if (auth.oauth && !url) return { code: "capture_unsupported", why: "OAuth settings on a command server" };
  const def: McpDef = {};
  if (command) def.command = toHome(command as string, home);
  if (args.length) def.args = args.map((a) => toHome(a, home));
  if (url) def.url = url as string;
  const values = Object.entries(env as Record<string, string>).sort(([a], [b]) => a.localeCompare(b));
  if (values.length) def.env = values.map(([k]) => k);
  if (auth.oauth) def.oauth = auth.oauth;
  if (Object.keys(native).length) def.native = { [opts.agent!]: mapStrings(native, (v) => toHome(v, home)) as Record<string, unknown> };
  if (auth.secret !== undefined) {
    const name = opts.secretName ?? clientSecretName(opts.server ?? "mcp");
    def.oauth = { ...def.oauth, client_secret: name };
    values.push([name, auth.secret]);
  }
  if ([def.command ?? "", ...(def.args ?? []), ...strings(def.native)].some(isAbsolutePath)) return { code: "capture_absolute_path", why: "an absolute path outside the home folder" };
  if (RELATIVE.test(def.command ?? "")) return { code: "capture_relative_path", why: "a command relative to the folder the agent starts it in" };
  if ("cwd" in native) return { code: "capture_relative_path", why: "a working folder (cwd) that only this agent sets" };
  return { def, secrets: values };
}

// What a comparison looks through: the formats the definitions came from, so a field one agent never shows
// (Claude's client secret, an empty oauth table without a marker) is not drift, and the agents whose native
// tables count.
export interface View {
  formats: McpFormat[];
  agents: string[];
}

const comparable = (d: McpDef, v: View) => ({
  command: d.command, args: d.args ?? [], url: d.url, env: [...(d.env ?? [])].sort(),
  oauth: v.formats.reduce((o, f) => projectOAuth(f.oauth, o), d.oauth),
  native: canon(v.agents.map((a) => d.native?.[a] ?? {})),
});
export const differs = (a: McpDef, b: McpDef, v: View) => {
  const x = comparable(a, v);
  const y = comparable(b, v);
  return FIELDS.filter((f) => JSON.stringify(x[f]) !== JSON.stringify(y[f]));
};

function safeValue(d: McpDef, f: (typeof FIELDS)[number], agent: string): string {
  if (f === "command") return d.command ?? "";
  if (f === "args") return JSON.stringify(d.args ?? []);
  if (f === "env") return (d.env ?? []).join(", ");
  if (f === "oauth") return d.oauth ? JSON.stringify(d.oauth) : "";
  if (f === "native") return JSON.stringify(canon(d.native?.[agent] ?? {}));
  if (!d.url) return "";
  try {
    const url = new URL(d.url);
    return url.search || url.username || url.password || urlCredential(url.href) ? "[redacted]" : d.url;
  } catch {
    return "[redacted]";
  }
}

// A scoped capture names only the surface's agent: a give for an entry that agent has switched off. User scope stands for every scope.
const targetFor = (s: Surface, scoped: boolean): Target => ({ agents: scoped ? [s.agent] : null, repos: s.repo === null ? null : [s.repo] });

export async function readSurface(s: Surface, needsYou: NeedsYou[]): Promise<{ servers: Servers; raw: string } | null> {
  if (s.base) {
    const tracked = await trackedPaths(s.base, [s.file]);
    if (!tracked) {
      needsYou.push({ reason_code: "tracked_check_failed", scope: s.scope, action: `git ls-files failed in ${s.base}; fix the checkout, then sync again.` });
      return null;
    }
    if (tracked.size) return null;
  }
  try {
    const raw = await readFile(s.file, "utf8");
    const servers = s.format.read(raw, s.project);
    return servers && { servers, raw };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    needsYou.push({ reason_code: "capture_read_failed", agent: s.agent, scope: s.scope, action: `Could not read ${s.file} (${safeMessage(e)}); fix it, then sync again.` });
    return null;
  }
}

export async function capture(device: Device, policyText: string, opts: CaptureOptions): Promise<CaptureResult> {
  const out: CaptureResult = { text: policyText, changes: [], effects: [], conflicts: [], needsYou: [], refused: false };
  const library = opts.libraryNames ?? [...listLibrary(device.repo).keys()];
  const shipped = repoSkillNames(device.repo);
  const parse = (t: string) => parsePolicy(t, library, sourceSkillNames(t), undefined, shipped);
  const first = parse(policyText);
  if (first.errors.length) {
    out.refused = true;
    out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${first.errors[0]!.message}); fix it, then sync again.` });
    return out;
  }
  let policy = first.policy;
  let text = policyText;
  const env = opts.env ?? process.env;
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const checkouts = opts.checkouts ?? await discoverCheckouts(device);
  const save = opts.setSecret ?? storeSecret;
  const stored = opts.getSecret ?? readSecret;
  const home = homedir();
  const owned = new Map<string, Hashes>();
  const stamps = new Map<string, string>();

  const check = (next: string, item: string, s: Surface): Policy | null => {
    const r = parse(next);
    if (!r.errors.length) return r.policy;
    out.needsYou.push({ reason_code: "policy_invalid", agent: s.agent, scope: s.scope, action: `Could not capture ${item} from ${s.file} (${r.errors[0]!.message}); edit ${POLICY_FILE} by hand.` });
    return null;
  };
  const addGive = (base: string, item: string, s: Surface, scoped: boolean): string | null => {
    try {
      const reach = give(undefined, targetFor(s, scoped));
      return sameReach(reach, everywhere()) ? base : setReach(base, item, reach);
    } catch (e) {
      out.needsYou.push({ reason_code: "policy_invalid", agent: s.agent, scope: s.scope, action: `Could not write the reach of ${item} (${(e as Error).message}); edit ${POLICY_FILE} by hand.` });
      return null;
    }
  };

  for (const s of surfaces(registry, agents, checkouts, env)) {
    if (owned.has(s.location)) continue;
    if (opts.repairCodexRegion && s.format.kind === "codex") {
      const owners = readOwned(opts.state, s.file, PLUGINS_PART);
      let moved: string[] = [];
      try {
        await editFile(s.file, (cur) => {
          const fix = cur === null ? null : repairCodexRegion(cur, owners);
          moved = fix?.moved ?? [];
          return fix?.text;
        });
      } catch {
        moved = [];
      }
      if (moved.length) {
        out.changes.push({ operation: "codex_region_repaired", item: s.file, summary: `Moved ${moved.join(", ")} out of the ${NAME} region in ${s.file}` });
      }
    }
    const read = await readSurface(s, out.needsYou);
    const own = { ...ownedAt(opts.state, s.location) };
    owned.set(s.location, own);
    if (!read) continue;
    const { servers, raw } = read;
    if (s.checkout && s.repo === null) {
      if (Object.keys(servers).some((n) => own[n] !== serverHash(servers[n]!)) || Object.keys(own).some((n) => !(n in servers))) {
        out.needsYou.push({ reason_code: "capture_no_identity", agent: s.agent, scope: s.scope, action: `${s.checkout.path} has no origin remote, so ${NAME} cannot write an entry for MCP changes in ${s.file}. Add an origin remote or make the change in ${POLICY_FILE}.` });
      }
      continue;
    }
    const label = agentLabel(s.agent);
    const source = `${s.file}:${s.keyPath.join(".")}`;
    let ownChanged = false;

    const hidden = hiddenAt(opts.state, s.location);
    const ignored = policy.agents[s.agent]?.mcp?.ignore ?? [];
    // A record lasts while the server is gone and the policy still gives it; a later deny or revoke ends it.
    const removed = removedAt(opts.state, s.location).filter((name) => !(name in servers) && visible(policy, `mcp:${name}`, s.agent, s.repo));
    for (const name of Object.keys(servers).sort()) {
      const native = servers[name]!;
      const off = native.disabled === true || native.enabled === false;
      if (ignored.includes(name) || (hidden.includes(name) && Object.keys(native).length === 1 && off)) continue;
      const hash = serverHash(native);
      const item = `mcp:${name}`;
      if (own[name] === hash) continue;
      const pdef = policy.mcp[name];
      const mapped = toDef(native, home, { format: s.format, agent: s.agent, server: name, secretName: pdef?.oauth?.client_secret });
      const view = { formats: [s.format], agents: [s.agent] };
      const conflict = (reason_code: Conflict["reason_code"], field: string, policy_value: string, harness_value: string, action: string) =>
        out.conflicts.push({ reason_code, item, agent: s.agent, scope: s.scope, field, policy_source: POLICY_FILE, harness_source: source, policy_value, harness_value, action });
      if (own[name] !== undefined) {
        const f = "def" in mapped && pdef ? differs(pdef, mapped.def, view)[0] : undefined;
        conflict("managed_field_changed", f ?? "definition", f ? safeValue(pdef!, f, s.agent) : "[redacted]", f && "def" in mapped ? safeValue(mapped.def, f, s.agent) : "[redacted]",
          `${source}:${name}.${f ?? "definition"} changed outside ${NAME}. Choose which value to keep.`);
        continue;
      }
      if (!("def" in mapped)) {
        const action = mapped.code === "capture_secret_inline"
          ? `${label}’s ${item} in ${s.file} has ${mapped.why}. Move the value into an environment variable, reference the variable name under [mcp.${name}] env in ${POLICY_FILE}, then sync again.`
          : `${label}’s ${item} in ${s.file} has ${mapped.why}; ${NAME} did not capture it. Define it in ${POLICY_FILE} by hand.`;
        out.needsYou.push({ reason_code: mapped.code, agent: s.agent, scope: s.scope, action });
        continue;
      }
      const diff = pdef ? differs(pdef, mapped.def, view) : [];
      if (pdef && diff.length) {
        const f = diff[0]!;
        conflict("definition_conflict", f, safeValue(pdef, f, s.agent), safeValue(mapped.def, f, s.agent), `Choose which definition to keep for ${item}: ${POLICY_FILE} and ${s.file} differ in ${f}.`);
        continue;
      }

      let next = text;
      const changes: Change[] = [];
      // A native add of a server the policy already defines must not widen its entry: the entry keeps it off.
      const added = !pdef;
      if (added) {
        const t = addGive(defineItem(next, item, mapped.def), item, s, off);
        if (t === null) continue;
        next = t;
        changes.push({ operation: "capture", item, summary: `Defined ${item} in ${POLICY_FILE} from ${label}’s config, reaching ${describeReach(give(undefined, targetFor(s, off)))}` });
      }
      const edited = next === text ? policy : check(next, item, s);
      if (!edited) continue;
      try {
        for (const [k, v] of mapped.secrets) {
          const have = await stored(k);
          if (have === null) await save(k, v);
          else if (have !== v) {
            out.needsYou.push({
              reason_code: "secret_conflict", agent: s.agent, scope: s.scope,
              action: `${s.file} sets ${k} for ${item} to a value that differs from the stored ${k}; ${NAME} kept the stored value. Store the one you want under ${k}, then sync again.`,
            });
          }
        }
      } catch (err) {
        out.needsYou.push(err instanceof SecretLocked
          ? { reason_code: "credential_unreadable", agent: s.agent, scope: s.scope, action: `${item} sets ${err.secret}, which ${err.store} holds but this session cannot unlock (as over SSH), so ${NAME} did not capture it. ${UNLOCK_ADVICE}` }
          : { reason_code: "secret_store_failed", agent: s.agent, scope: s.scope, action: `Could not store the credentials of ${item} (${safeMessage(err)}); ${NAME} did not capture it. Sync again.` });
        continue;
      }
      text = next;
      policy = edited;
      out.changes.push(...changes);
      const on = visible(policy, item, s.agent, s.repo);
      if (added) out.effects.push({ item, agent: s.agent, scope: s.scope, layer: "policy", before: "unselected", after: on ? "given" : "off", state: "applied" });
      if (!on) {
        const then = s.format.fixed?.(raw).includes(name)
          ? `remove it from ${s.file} by hand, or widen that entry to keep it`
          : `${NAME} will remove it from ${s.file}. Widen that entry to keep it`;
        out.needsYou.push({
          reason_code: "capture_blocked", agent: s.agent, scope: s.scope,
          action: `${label} added ${item}, but ${entryText(policy, entryRef(item)!)}, which leaves ${label} out in ${s.scope}; ${then}.`,
        });
      }
      own[name] = hash;
      ownChanged = true;
    }

    const pending = pendingAddAt(opts.state, s.location);
    setPendingAdd(opts.state, s.location, pending.filter((name) => !(name in servers)));
    for (const name of Object.keys(own).sort()) {
      if (name in servers || pending.includes(name) || ignored.includes(name)) continue;
      const item = `mcp:${name}`;
      delete own[name];
      ownChanged = true;
      if (!visible(policy, item, s.agent, s.repo)) continue;
      // A removal inside one agent stays on this device: the shared policy and every other device are untouched.
      removed.push(name);
      out.effects.push({ item, agent: s.agent, scope: s.scope, layer: "config", before: "enabled", after: "removed here", state: "applied" });
      out.needsYou.push({
        reason_code: "removed_locally", agent: s.agent, scope: s.scope,
        action: `${label} removed ${item} from ${s.file} on this device, so ${NAME} leaves it off for ${label} here; ${POLICY_FILE} and other devices are unchanged. Run \`${NAME} restore ${item} --agent ${s.agent}\` to bring it back, or \`${NAME} deny ${item} --agent ${s.agent}\` to turn it off everywhere.`,
      });
    }
    setRemoved(opts.state, s.location, removed);

    if (ownChanged && s.format.restamp) {
      const st = s.format.restamp(raw, Object.keys(own).filter((n) => servers[n] && serverHash(servers[n]!) === own[n]));
      if (st !== undefined) stamps.set(stampKey(s.location), st);
    }
  }

  for (const [loc, own] of owned) setOwned(opts.state, loc, own);
  for (const [k, st] of stamps) opts.state.hashes[k] = st;
  out.text = text;
  return out;
}
