import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { safeMessage, serverHash } from "./agents/mcpserver.js";
import { activeAgents, loadRegistry, type Env } from "./agents/registry.js";
import { differs, readSurface, toDef } from "./capture.js";
import { discoverCheckouts, expandHome, listLibrary, type Checkout, type Device } from "./device.js";
import { replaceFileSync } from "./fsedit.js";
import { scanIntake } from "./intake.js";
import { NAME, POLICY_FILE } from "./name.js";
import { agentLabel, type Change, type NeedsYou } from "./output.js";
import { defineItem, setExport, setReach } from "./policy/edit.js";
import { describeReach, give, nowhere, type Target } from "./policy/reach.js";
import { visible } from "./policy/resolve.js";
import { emptyPolicy, type McpDef, type Reach } from "./policy/types.js";
import { EXPORT_ROOTS, stampOf } from "./render/exports.js";
import { planLinks, yamlGet } from "./render/links.js";
import { trackedPaths } from "./worktrees.js";
import { adoptOverrides, planOverrides } from "./render/overrides.js";
import { pluginStates } from "./render/plugin-state.js";
import { getSecret as readSecret, SecretLocked, setSecret as storeSecret, UNLOCK_ADVICE } from "./secrets.js";
import { loadState, saveState, type State } from "./state.js";
import { ownedAt, setOwned, stampKey, surfaces, type McpFormat, type Surface } from "./surfaces.js";
import { parsePolicyAt } from "./sources/catalog.js";

export interface ImportOptions {
  state?: State;
  env?: Env;
  checkouts?: Checkout[];
}

export interface ImportResult {
  policyText: string;
  plan: Change[];
  needsYou: NeedsYou[];
  state: State;
  secrets: [string, string][];
}

type Scope = string | null;
type Coverage = Map<string, Map<Scope, Set<string>>>;
interface Spec { repos: "*" | string[]; agents?: string[] }

const key = (xs: string[]) => [...xs].sort().join(",");

function cover(cov: Coverage, item: string, scope: Scope, agents: string[]) {
  const scopes = cov.get(item) ?? new Map<Scope, Set<string>>();
  const set = scopes.get(scope) ?? new Set<string>();
  for (const a of agents) set.add(a);
  scopes.set(scope, set);
  cov.set(item, scopes);
}

// Agent-scoped gives that make the item visible where it is found today without blocking later grants.
export function rectsFor(scopes: Map<Scope, Set<string>>, all: string[]): Spec[] {
  const user = [...(scopes.get(null) ?? [])].sort();
  const isAll = (xs: string[]) => key(xs) === key(all);
  const out: Spec[] = [];
  if (user.length) out.push(isAll(user) ? { repos: "*" } : { repos: "*", agents: user });
  const groups = new Map<string, string[]>();
  for (const [scope, set] of [...scopes].filter(([s]) => s !== null).sort(([a], [b]) => a!.localeCompare(b!))) {
    const rest = [...set].filter((a) => !user.includes(a)).sort();
    if (rest.length) groups.set(key(rest), [...(groups.get(key(rest)) ?? []), scope!]);
  }
  for (const [agents, rs] of groups) {
    const list = agents.split(",");
    out.push(isAll(list) ? { repos: rs } : { repos: rs, agents: list });
  }
  return out;
}

const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
const names = (dir: string) => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};
const owner = (id: string) => id.slice(0, id.lastIndexOf("/"));
const last = (id: string) => id.slice(id.lastIndexOf("/") + 1);

export async function importMachine(device: Device, opts: ImportOptions = {}): Promise<ImportResult> {
  const env = opts.env ?? process.env;
  const state: State = structuredClone(opts.state ?? loadState());
  const registry = loadRegistry(emptyPolicy(), env);
  const agents = activeAgents(emptyPolicy()).filter((a) => registry[a]);
  const checkouts = opts.checkouts ?? await discoverCheckouts(device);
  const library = listLibrary(device.repo);
  const byReal = new Map([...library].map(([n, d]) => [real(d) ?? d, n]));
  const identities = [...new Set(checkouts.flatMap((c) => (c.identity ? [c.identity] : [])))].sort();
  const plan: Change[] = [];
  const needsYou: NeedsYou[] = [];
  const cov: Coverage = new Map();
  const home = homedir();

  const seenLinks: { path: string; skill: string }[] = [];
  const scanLinks = (roots: Map<string, string[]>, scope: Scope) => {
    for (const [root, readers] of roots) {
      for (const n of names(root)) {
        const path = join(root, n);
        const skill = isLink(path) ? byReal.get(real(path) ?? "") : undefined;
        if (!skill) continue;
        seenLinks.push({ path, skill });
        cover(cov, `skill:${skill}`, scope, readers);
      }
    }
  };
  const rootsOf = (base: string | null) => {
    const roots = new Map<string, string[]>();
    for (const a of agents) {
      const def = registry[a]!;
      for (const r of base === null ? def.skillRoots.user : def.skillRoots.project) {
        const root = base === null ? expandHome(r.path) : join(base, r.path);
        roots.set(root, [...(roots.get(root) ?? []), a]);
      }
    }
    return roots;
  };
  scanLinks(rootsOf(null), null);
  for (const co of checkouts) {
    for (const wt of co.worktrees) {
      if (co.identity) scanLinks(rootsOf(wt), co.identity);
      else if ([...rootsOf(wt).keys()].some((r) => names(r).some((n) => isLink(join(r, n))))) {
        needsYou.push({ reason_code: "import_no_identity", scope: `repo:${co.path}`, action: `${co.path} has no origin remote, so ${NAME} cannot write entries for its skill links or MCP servers. Add an origin remote, then import again.` });
      }
    }
  }

  const defs = new Map<string, { def: McpDef; file: string; count: number; formats: McpFormat[]; agents: string[] }>();
  const secrets = new Map<string, string>();
  const found: { s: Surface; name: string; hash: string; raw: string }[] = [];
  const read = new Set<string>();
  for (const s of surfaces(registry, agents, checkouts, env)) {
    if (read.has(s.location)) continue;
    read.add(s.location);
    const got = await readSurface(s, needsYou);
    if (!got) continue;
    if (s.checkout && s.repo === null) {
      if (Object.keys(got.servers).length) {
        needsYou.push({ reason_code: "import_no_identity", agent: s.agent, scope: s.scope, action: `${s.checkout.path} has no origin remote, so ${NAME} did not import the MCP servers in ${s.file}. Add an origin remote, then import again.` });
      }
      continue;
    }
    for (const name of Object.keys(got.servers).sort()) {
      const native = got.servers[name]!;
      const item = `mcp:${name}`;
      const kept = defs.get(name);
      const mapped = toDef(native, home, { format: s.format, agent: s.agent, server: name, secretName: kept?.def.oauth?.client_secret });
      if (!("def" in mapped)) {
        const action = mapped.code === "capture_secret_inline"
          ? `${agentLabel(s.agent)}’s ${item} in ${s.file} has ${mapped.why}. Move the value into an environment variable, reference the variable name under [mcp.${name}] env in ${POLICY_FILE}, then import again.`
          : `${agentLabel(s.agent)}’s ${item} in ${s.file} has ${mapped.why}; ${NAME} did not import it. Define it in ${POLICY_FILE} by hand.`;
        needsYou.push({ reason_code: mapped.code, agent: s.agent, scope: s.scope, action });
        continue;
      }
      const view = { formats: [...(kept?.formats ?? []), s.format], agents: kept?.agents.includes(s.agent) ? [s.agent] : [] };
      const diff = kept ? differs(kept.def, mapped.def, view) : [];
      if (kept && diff.length) {
        needsYou.push({ reason_code: "definition_conflict", agent: s.agent, scope: s.scope, action: `${item} in ${s.file} differs from the one in ${kept.file} (${diff[0]}); ${NAME} kept the first. Choose which definition to keep in ${POLICY_FILE}.` });
        continue;
      }
      let clash = false;
      for (const [k, v] of mapped.secrets) {
        const have = secrets.get(k);
        if (have !== undefined && have !== v) clash = true;
      }
      if (clash) {
        needsYou.push({ reason_code: "secret_conflict", agent: s.agent, scope: s.scope, action: `${s.file} sets a credential of ${item} to a value that differs from another native file; ${NAME} kept the first. Store the one you want, then sync.` });
        continue;
      }
      for (const [k, v] of mapped.secrets) secrets.set(k, v);
      if (kept) {
        kept.count++;
        kept.formats.push(s.format);
        kept.agents.push(s.agent);
        // Agreeing entries can each show part of the oauth table (Claude never shows the client secret) and each
        // carry their own agent's native keys: keep every part.
        if (kept.def.oauth || mapped.def.oauth) kept.def.oauth = { ...mapped.def.oauth, ...kept.def.oauth };
        if (mapped.def.native) kept.def.native = { ...mapped.def.native, ...kept.def.native };
      } else defs.set(name, { def: mapped.def, file: s.file, count: 1, formats: [s.format], agents: [s.agent] });
      cover(cov, item, s.repo, [s.agent]);
      found.push({ s, name, hash: serverHash(native), raw: got.raw });
    }
  }

  const manual: string[] = [];
  let text = `# Imported by ${NAME} from the skill links and MCP servers on device "${device.device}".\n`;
  for (const [name, dir] of library) {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readText(join(dir, "SKILL.md")))?.[1];
    if (fm === undefined || yamlGet(fm, "disable-model-invocation") !== "true") continue;
    text = defineItem(text, `skill:${name}`, { invocation: "manual" });
    manual.push(`skill:${name}`);
    plan.push({ operation: "define", item: `skill:${name}`, summary: `Define skill:${name} as manual-only, from its frontmatter` });
  }
  for (const [name, d] of [...defs].sort(([a], [b]) => a.localeCompare(b))) {
    text = defineItem(text, `mcp:${name}`, d.def);
    plan.push({ operation: "define", item: `mcp:${name}`, summary: `Define mcp:${name} once, from ${d.count} native ${d.count === 1 ? "entry" : "entries"}` });
  }

  const targetOf = (spec: Spec): Target => {
    if (spec.repos === "*") return { agents: spec.agents ?? null, repos: null };
    const rs = spec.repos;
    const o = owner(rs[0]!);
    const glob = rs.length > 1 && rs.every((r) => owner(r) === o) && key(identities.filter((i) => owner(i) === o)) === key(rs);
    return { agents: spec.agents ?? null, repos: glob ? [`${o}/*`] : rs };
  };

  for (const item of [...cov.keys()].sort()) {
    const reach = rectsFor(cov.get(item)!, agents).reduce<Reach | undefined>((acc, spec) => give(acc, targetOf(spec)), undefined);
    if (!reach) continue;
    text = setReach(text, item, reach);
    plan.push({ operation: "entry", item, summary: `${item} reaches ${describeReach(reach)}` });
  }
  // An entry with no reach keys reaches everywhere, so a manual-only skill no agent links here gets an empty list.
  for (const item of manual.filter((i) => !cov.has(i))) {
    text = setReach(text, item, nowhere());
    plan.push({ operation: "entry", item, summary: `${item} reaches no agent; no agent links it on this device` });
  }

  const shortNames = identities.map(last);
  for (const co of checkouts) {
    if (!co.identity) continue;
    const repoKey = shortNames.filter((n) => n === last(co.identity!)).length > 1 ? co.identity : last(co.identity);
    const copies = EXPORT_ROOTS.flatMap((r) => names(join(co.path, r)).map((n) => join(co.path, r, n)))
      .filter((d) => library.has(basename(d)) && !isLink(d) && existsSync(join(d, "SKILL.md")));
    const tracked = await trackedPaths(co.path, copies);
    if (!tracked) {
      needsYou.push({ reason_code: "tracked_check_failed", scope: `repo:${co.identity}`, action: `git ls-files failed in ${co.path}; fix the checkout, then import again.` });
      continue;
    }
    const mirrored: Record<string, string> = {};
    for (const d of copies.filter((c) => tracked.has(c))) {
      const skill = basename(d);
      if (stampOf(readText(join(d, "SKILL.md")))) mirrored[skill] = "mirror";
      else needsYou.push({ reason_code: "export_unknown_base", scope: `repo:${co.identity}`, action: `${d} is a tracked copy of ${skill} with no generated-from stamp, so ${NAME} cannot tell which library version it came from. Compare it by hand; add ${skill} under [exports] ${repoKey} if it should follow the library.` });
    }
    if (Object.keys(mirrored).length) {
      text = setExport(text, repoKey, mirrored);
      plan.push({ operation: "export", item: Object.keys(mirrored).map((s) => `skill:${s}`).join(", "), summary: `Track ${Object.keys(mirrored).join(", ")} in ${repoKey} as library exports` });
    }
  }

  const parsed = parsePolicyAt(device.repo, text);
  if (parsed.errors.length) throw new Error(`the imported ${POLICY_FILE} does not parse (${parsed.errors[0]!.message})`);
  const policy = parsed.policy;

  const plugins = pluginStates(policy, device, state, env);
  const links = await planLinks(policy, device, { scope: "all", checkouts }, state, env, plugins);
  needsYou.push(...links.needsYou);
  const placed = new Set<string>();
  let ownedLinks = 0;
  for (const a of links.actions) {
    if (a.kind !== "link") continue;
    placed.add(a.path);
    if (isLink(a.path) && real(a.path) === real(a.target)) {
      if (state.links[a.path] === undefined) ownedLinks++;
      state.links[a.path] = a.target;
    } else if (!existsSync(a.path)) {
      plan.push({ operation: "link", item: `skill:${a.skill}`, summary: `First sync links skill:${a.skill} in ${join(a.path, "..")}` });
    }
  }
  if (ownedLinks) plan.push({ operation: "own", item: "skills", summary: `Take ownership of ${ownedLinks} existing skill ${ownedLinks === 1 ? "link" : "links"}` });
  for (const l of seenLinks.filter((x) => !placed.has(x.path))) {
    needsYou.push({ reason_code: "link_not_reproduced", action: `${l.path} links to skill:${l.skill}, but the imported entries place it elsewhere; ${NAME} leaves it. Remove it if it is a duplicate.` });
  }

  for (const co of checkouts) {
    const ov = await planOverrides(policy, device, co, state, env, plugins);
    needsYou.push(...ov.needsYou);
    const adopted = await adoptOverrides(ov.actions, state);
    plan.push(...adopted.changed);
    needsYou.push(...adopted.needsYou);
  }

  const own = new Map<string, { s: Surface; raw: string; names: Record<string, string> }>();
  for (const f of found) {
    const item = `mcp:${f.name}`;
    if (!visible(policy, item, f.s.agent, f.s.repo)) continue;
    if (f.s.repo !== null && visible(policy, item, f.s.agent, null)) {
      needsYou.push({ reason_code: "mcp_duplicate_removed", agent: f.s.agent, scope: f.s.scope, action: `The first sync removes the project copy of ${item} from ${f.s.file} (${f.s.scope}); it stays at user scope for ${agentLabel(f.s.agent)}. Keep a copy elsewhere if you need it.` });
      continue;
    }
    const o = own.get(f.s.location) ?? { s: f.s, raw: f.raw, names: {} };
    o.names[f.name] = f.hash;
    own.set(f.s.location, o);
  }
  const ownedMcp = new Map<string, number>();
  for (const [loc, o] of own) {
    const merged = { ...ownedAt(state, loc), ...o.names };
    setOwned(state, loc, merged);
    const st = o.s.format.restamp?.(o.raw, Object.keys(merged));
    if (st !== undefined) state.hashes[stampKey(loc)] = st;
    for (const n of Object.keys(o.names)) ownedMcp.set(n, (ownedMcp.get(n) ?? 0) + 1);
  }
  for (const [n, c] of [...ownedMcp].sort(([a], [b]) => a.localeCompare(b))) {
    plan.push({ operation: "own", item: `mcp:${n}`, summary: `Take ownership of ${c} existing native mcp:${n} ${c === 1 ? "entry" : "entries"}` });
  }

  for (const c of await scanIntake(device, registry, new Date(), { state, settle: false })) {
    if (c.kind === "adopt") {
      needsYou.push({ reason_code: "intake_candidate", action: `${c.path} is a skill folder outside the library; the first sync moves it into the library and gives it to every agent. Move or rename it before then if that is not what you want.` });
    } else if (c.needsYou) needsYou.push(c.needsYou);
  }

  return { policyText: text, plan, needsYou, state, secrets: [...secrets].sort(([a], [b]) => a.localeCompare(b)) };
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export interface ApplyImportDeps {
  getSecret?: (name: string) => Promise<string | null>;
  setSecret?: (name: string, value: string) => Promise<unknown>;
}

export async function applyImport(device: Device, r: ImportResult, deps: ApplyImportDeps = {}): Promise<NeedsYou[]> {
  const out: NeedsYou[] = [];
  const get = deps.getSecret ?? ((n: string) => readSecret(n));
  const set = deps.setSecret ?? ((n: string, v: string) => storeSecret(n, v));
  for (const [k, v] of r.secrets) {
    try {
      const have = await get(k);
      if (have === null) await set(k, v);
      else if (have !== v) out.push({ reason_code: "secret_conflict", action: `A native file sets ${k} to a value that differs from the stored ${k}; ${NAME} kept the stored value. Store the one you want under ${k}, then sync.` });
    } catch (e) {
      out.push(e instanceof SecretLocked
        ? { reason_code: "credential_unreadable", action: `A native file sets ${k}, which ${e.store} holds but this session cannot unlock (as over SSH), so ${NAME} did not store it. ${UNLOCK_ADVICE}` }
        : { reason_code: "secret_store_failed", action: `Could not store ${k} (${safeMessage(e)}); fix the credential store and run ${NAME} secret set ${k}, then sync.` });
    }
  }
  const file = join(device.repo, POLICY_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, r.policyText);
    replaceFileSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
  const blocked = saveState(r.state);
  if (blocked) out.push(blocked);
  return out;
}
