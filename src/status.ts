import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { safeMessage } from "./agents/mcpserver.js";
import { activeAgents, loadRegistry, type AgentDef } from "./agents/registry.js";
import { capture } from "./capture.js";
import { expandHome, listLibrary, type Checkout } from "./device.js";
import { checkControl } from "./external.js";
import { externalLabel, externalUnion, readInventories } from "./inventory.js";
import { scanIntake } from "./intake.js";
import { readJournal } from "./journal.js";
import { NAME, POLICY_FILE } from "./name.js";
import { inspectOverlays } from "./overlay.js";
import { agentLabel, type Effect, type NeedsYou, type Result, type Unchanged } from "./output.js";
import { fmtPolicy } from "./policy/edit.js";
import { everywhere, sameReach } from "./policy/reach.js";
import { effective, entryName, entryRef, expandItems, explain, sourceMode } from "./policy/resolve.js";
import { NATIVE_AGENTS, parseItemId, type Policy } from "./policy/types.js";
import { inside, planLinks, type Action } from "./render/links.js";
import { planExports, type ExportState } from "./render/exports.js";
import { renderManagedHooks } from "./hooks/managed/render.js";
import { planMcp, previewMcp } from "./render/mcp.js";
import { inspectJson, inspectPlugin, planOverrides, planUserOverrides, readOwned, type OverrideAction } from "./render/overrides.js";
import { planPlugins } from "./render/plugins.js";
import { pluginStates } from "./render/plugin-state.js";
import { dirtyPaths } from "./repo.js";
import { loadState, type State } from "./state.js";
import { mcpLocation, ownedAt, ownedLocations } from "./surfaces.js";
import { context, countRange, git, inspectSkillEdits, nestedNeedsYou, note, pendingOwnEdits, planningInputs, plural, readDevice, realOr, uncommitted, type Ctx, type SyncDeps } from "./sync.js";
import { changedSkillFolders, commitsBehind } from "./sources/cache.js";
import { parsePolicyAt } from "./sources/catalog.js";
import { observeNative, planNative, type NativeAction } from "./sources/native.js";

const STALE_SYNC_MS = 60 * 60_000;

const EXPORT_ACTIONS: Record<Exclude<ExportState, "in_sync">, (skill: string, repo: string) => string> = {
  library_ahead: (k, r) => `The library copy of ${k} is newer than the copy in ${r}; run ${NAME} export-patch ${k} --repo ${r}, then open a PR in ${r}.`,
  edited_in_repo: (k, r) => `The copy of ${k} in ${r} was edited there; update the library from it, or open a PR in ${r} to restore it.`,
  both_changed: (k, r) => `The library and ${r} both changed ${k}; merge them by hand, then open a PR in ${r} with the result.`,
  fork_changed: (k, r) => `The copy of ${k} in ${r} has no stamp from the library history; compare it by hand before updating either side.`,
};

function pendingLink(a: Action, state: State): boolean {
  if (a.kind === "exclude") return false;
  let current: string | null = null;
  try {
    current = realpathSync(a.path);
  } catch {
    current = null;
  }
  if (a.kind === "unlink") return current !== null;
  return state.links[a.path] !== a.target || current !== realOr(a.target);
}

async function checkOverride(a: OverrideAction, state: State): Promise<{ wait: boolean; writes: boolean; needsYou: NeedsYou[] }> {
  if (a.kind === "exclude") return { wait: false, writes: false, needsYou: [] };
  if (a.kind === "json" || a.kind === "plugin") {
    let text: string | null = null;
    try {
      text = readFileSync(a.file, "utf8");
    } catch {
      // absent: a sync would create it
    }
    if (a.kind === "json") {
      const { pending, writes, needsYou } = inspectJson(a, state, text);
      return { wait: pending, writes, needsYou };
    }
    const { pending, writes, needsYou } = await inspectPlugin(a, state, text);
    return { wait: pending, writes, needsYou };
  }
  const mine = [...readOwned(state, a.file, "skills-config"), ...readOwned(state, a.file, "skills-config-hand")].filter((p) => a.scope.some((w) => inside(w, p)));
  const wait = JSON.stringify(mine.sort()) !== JSON.stringify([...new Set(a.entries)].sort());
  return { wait, writes: wait, needsYou: [] };
}

// A7: the observed state of a checked location. Status writes nothing, so both ends are the observation.
type Seen = [string, string];
const checked = (pending: boolean, waiting: Seen, settled: Seen): Seen => (pending ? waiting : settled);
const LINKED: Seen = ["linked", "linked"];
const ABSENT: Seen = ["absent", "absent"];
const HIDDEN: Seen = ["hidden", "hidden"];
const SHOWN: Seen = ["shown", "shown"];

function readersOf(registry: Record<string, AgentDef>, agents: string[], dir: string): string[] {
  const d = realOr(dir);
  return agents.filter((a) => registry[a]!.skillRoots.user.some((r) => realOr(expandHome(r.path)) === d));
}

// Which agent and scope owns a native MCP location.
export function locate(registry: Record<string, AgentDef>, agents: string[], checkouts: Checkout[], loc: string): { agent: string; scope: string; repo: string | null } | null {
  if (loc === "claude:user") return agents.includes("claude") ? { agent: "claude", scope: "user", repo: null } : null;
  if (loc.startsWith("claude:local:")) {
    const path = loc.slice("claude:local:".length);
    const co = checkouts.find((c) => c.path === path);
    return { agent: "claude", scope: `repo:${co?.identity ?? path}`, repo: co?.identity ?? path };
  }
  const file = loc.slice(loc.indexOf(":") + 1);
  for (const agent of agents) {
    const m = registry[agent]!.mcp;
    if (m.user && realOr(expandHome(m.user)) === realOr(file)) return { agent, scope: "user", repo: null };
    if (!m.project || !file.endsWith(`${sep}${m.project}`)) continue;
    const co = checkouts.find((c) => c.worktrees.some((w) => file === w || file.startsWith(`${w}${sep}`)));
    if (co) return { agent, scope: `repo:${co.identity ?? co.path}`, repo: co.identity };
  }
  return null;
}

const OBSERVED_BEFORE: Record<NativeAction["op"], string> = {
  install: "absent", adopt: "enabled", restore: "absent", reinstall: "enabled", enable: "disabled", disable: "enabled", remove: "enabled",
};

const OBSERVED_AFTER: Record<NativeAction["op"], string> = {
  install: "enabled", adopt: "absent", restore: "enabled", reinstall: "enabled", enable: "enabled", disable: "disabled", remove: "absent",
};

export async function status(deps: SyncDeps = {}): Promise<Result> {
  const out: Result = { status: "no_change", changed: [], effect: [], unchanged: [], needsYou: [], next: [], changedText: "Nothing. Status is read-only." };
  try {
    return await inspect(context({ scope: "all", quiet: false }, deps), out);
  } catch (e) {
    out.needsYou.push({ reason_code: "status_failed", action: `Status could not finish (${safeMessage(e)}); fix it, then run ${NAME} status again.` });
    return out;
  }
}

async function inspect(ctx: Ctx, out: Result): Promise<Result> {
  const loaded = readDevice();
  if (!("device" in loaded)) {
    out.needsYou.push(loaded.missing ? { reason_code: "device_missing", action: `Set up this device: ${(loaded.result as Unchanged).reason}.` } : (loaded.result as NeedsYou));
    out.next = [`${NAME} install-device`];
    return out;
  }
  const device = loaded.device;
  const repo = device.repo;
  const drift: string[] = [];
  const pending = (item: string, agent: string, scope: string, observed: string, why: string) => {
    out.effect.push({ item, agent, scope, layer: "config", before: observed, after: observed, state: "unchanged" });
    drift.push(why);
  };

  const porcelain = await dirtyPaths(repo).then((p) => p.join("\n"), () => null);
  if (porcelain === null) out.needsYou.push({ reason_code: "repo_unreadable", action: `${repo} is not a readable git checkout; fix it, then sync again.` });
  else if (porcelain) {
    let own: string[] | null = null;
    try {
      own = await pendingOwnEdits(repo, loadState());
    } catch {
      own = null;
    }
    if (own) out.needsYou.push(uncommitted(repo, own));
    else {
      const scan = await inspectSkillEdits(repo, ctx.now(), true);
      for (const rel of scan.nested) out.needsYou.push(nestedNeedsYou(rel));
      if (scan.kind === "settling") {
        out.unchanged.push(note("skill_edits_settling", `Edits to ${scan.items.join(", ")} are still settling; the next sync commits them once untouched for a minute`));
      } else if (scan.kind === "ready") {
        drift.push(`edits to ${scan.items.join(", ")} wait to be committed`);
      } else if (scan.kind !== "nested") {
        out.needsYou.push({ reason_code: "dirty_clone", action: `Commit or move your local changes in ${repo}.` });
      }
    }
  }
  const ahead = await countRange(repo, ["HEAD", "--not", "--remotes"]);
  if (ahead) drift.push(`${plural(ahead, "local commit")} not pushed`);
  const syncs = readJournal().filter((e) => e.event === "sync");
  const good = syncs.filter((e) => e.before === "ok" || e.before === "ahead").at(-1);
  if (good && ctx.now().getTime() - Date.parse(good.timestamp) > STALE_SYNC_MS) {
    out.needsYou.push({ reason_code: "sync_stale", action: `The last successful sync was at ${good.timestamp}, over an hour ago; the hooks or timer may have stopped. Run ${NAME} install-device again, then ${NAME} sync.` });
  }
  const last = syncs.at(-1);
  if (last?.before === "fetch_failed") out.needsYou.push({ reason_code: "fetch_failed", action: `The last sync at ${last.timestamp} could not fetch origin for ${repo}; fix git access to origin, then sync again.` });
  else if (last && last.before !== "ok" && last.before !== "ahead") out.unchanged.push(note(`last_pull_${last.before}`, `The last sync at ${last.timestamp} did not pull (${last.before})`));

  let text: string;
  let state: State;
  try {
    text = readFileSync(join(repo, POLICY_FILE), "utf8");
    state = loadState();
  } catch (e) {
    out.needsYou.push({ reason_code: "policy_unreadable", action: `Could not read ${POLICY_FILE} or the ownership state (${safeMessage(e)}).` });
    return out;
  }
  const parsed = parsePolicyAt(repo, text);
  if (parsed.errors.length) {
    out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${parsed.errors[0]!.message}); fix it, then sync again.` });
    return out;
  }
  const policy = parsed.policy;
  const registry = loadRegistry(policy, ctx.env);
  const { scoped, checkouts, needsYou: unreadable } = await planningInputs(ctx, device, state, out.unchanged);
  out.needsYou.push(...unreadable);

  for (const c of await scanIntake(scoped, registry, ctx.now(), { state })) {
    if (c.kind === "adopt") for (const agent of c.agents) pending(`skill:${c.name}`, agent, "user", "harness folder", `skill:${c.name} would be adopted into the library`);
    else if (c.needsYou) out.needsYou.push(c.needsYou);
  }
  const cap = await capture(scoped, text, { state: structuredClone(state), env: ctx.env, checkouts, getSecret: ctx.getSecret, setSecret: async () => undefined });
  for (const ch of cap.changes) drift.push(`${ch.item} would be captured`);
  out.effect.push(...cap.effects.map((e): Effect => ({ ...e, after: e.before, state: "unchanged" })));
  out.needsYou.push(...cap.needsYou, ...cap.conflicts.map((c) => ({ reason_code: c.reason_code, agent: c.agent, scope: c.scope, action: c.action })));

  const plugins = pluginStates(policy, scoped, state, ctx.env);
  const links = await planLinks(policy, scoped, "all", state, ctx.env, plugins);
  out.needsYou.push(...links.needsYou);
  const skills = new Set<string>();
  const agents = activeAgents(policy).filter((a) => registry[a]);
  for (const a of links.actions) {
    if (a.kind === "exclude") continue;
    const item = `skill:${a.skill}`;
    const wait = pendingLink(a, state);
    const scopeOf = (path: string) => {
      const co = checkouts.find((c) => c.worktrees.some((w) => path === w || path.startsWith(`${w}${sep}`)));
      return co ? `repo:${co.identity ?? co.path}` : "user";
    };
    if (a.kind === "link") {
      skills.add(a.skill);
      const [seen, now] = checked(wait, ABSENT, LINKED);
      for (const agent of a.agents) {
        out.effect.push({ item, agent, scope: a.scope, layer: "config", before: seen, after: now, state: "unchanged" });
      }
    } else {
      const [seen, now] = checked(wait, LINKED, ABSENT);
      for (const agent of readersOf(registry, agents, dirname(a.path))) {
        out.effect.push({ item, agent, scope: scopeOf(a.path), layer: "config", before: seen, after: now, state: "unchanged" });
      }
    }
    if (wait) drift.push(`${item} needs ${a.kind === "link" ? "a link" : "unlinking"} at ${a.path}`);
  }
  const checkActions = async (actions: OverrideAction[], scope: string) => {
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      const { wait, writes, needsYou } = await checkOverride(a, state);
      out.needsYou.push(...needsYou);
      if (a.kind === "plugin") {
        for (const w of a.want) {
          const settled = w.on ? "enabled" : "disabled";
          const [seen, now] = checked(wait, ["outdated", "outdated"], [settled, settled]);
          out.effect.push({ item: w.item, agent: a.agent, scope, layer: "config", before: seen, after: now, state: "unchanged" });
        }
        // A restore puts the value the file had before enplace touched it back.
        for (const r of a.restore) {
          const [seen, now] = checked(wait, ["outdated", "outdated"], ["observed", "observed"]);
          out.effect.push({ item: r.item, agent: a.agent, scope, layer: "config", before: seen, after: now, state: "unchanged" });
        }
        // A file whose entries already match still needs a sync when only enplace's record of it changes.
        if (wait) drift.push(writes ? `${a.file} needs its plugin entries updated` : `${a.file} needs only ${NAME}'s record of it updated, not the file; run sync`);
        continue;
      }
      const agent = a.kind === "codex" ? "codex"
        : a.kind === "json" && a.scope === "user" ? a.agent
        : agents.find((id) => [registry[id]!.hideRepoCopy?.file, registry[id]!.skillHide?.file].some((f) => f && a.file.endsWith(`${sep}${f}`))) ?? "all";
      for (const entry of a.entries) {
        const on = a.kind === "json" && a.on?.includes(entry);
        const [seen, now] = checked(wait, on ? HIDDEN : SHOWN, on ? SHOWN : HIDDEN);
        out.effect.push({ item: `${a.kind === "json" ? a.item ?? "skill" : "skill"}:${entry}`, agent, scope, layer: "config", before: seen, after: now, state: "unchanged" });
      }
      if (wait) drift.push(writes ? `${a.file} needs its overrides updated` : `${a.file} needs only ${NAME}'s record of it updated, not the file; run sync`);
    }
  };
  await checkActions(planUserOverrides(policy, state, ctx.env), "user");
  // sync plans the user scope's plugin files in the same pass as each checkout's, at every scope.
  const userPlugins = await planPlugins({ policy, inventory: plugins.inventory, registry, agents, state, checkout: null, env: ctx.env });
  out.needsYou.push(...userPlugins.needsYou);
  out.unchanged.push(...userPlugins.unchanged);
  await checkActions(userPlugins.actions, "user");
  for (const co of checkouts) {
    const ov = await planOverrides(policy, scoped, co, state, ctx.env, plugins);
    const pl = await planPlugins({ policy, inventory: plugins.inventory, registry, agents, state, checkout: co, env: ctx.env });
    out.needsYou.push(...ov.needsYou, ...pl.needsYou);
    out.unchanged.push(...pl.unchanged);
    await checkActions([...ov.actions, ...pl.actions], `repo:${co.identity ?? co.path}`);
  }
  const overlays = await inspectOverlays(state, (wt) => checkouts.some((c) => c.worktrees.includes(wt)));
  out.needsYou.push(...overlays.needsYou);
  out.unchanged.push(...overlays.unchanged);
  const exports = await planExports(policy, listLibrary(repo), checkouts);
  out.needsYou.push(...exports.needsYou);
  for (const x of exports.states) {
    if (x.state === "in_sync") continue;
    out.effect.push({ item: `skill:${x.skill}`, agent: "all", scope: x.repo, layer: "source", before: x.state, after: x.state, state: "unchanged" });
    out.needsYou.push({ reason_code: `export_${x.state}`, scope: x.repo, action: EXPORT_ACTIONS[x.state](x.skill, x.repo) });
  }
  const mcp = await planMcp(policy, scoped, "all", state, { env: ctx.env, getSecret: ctx.getSecret });
  out.needsYou.push(...mcp.needsYou);
  const servers = new Set(mcp.unchanged.flatMap((u) => u.items).filter((i) => i.startsWith("mcp:")));
  const drifted = new Set<string>();
  for (const a of mcp.actions) {
    if (a.kind === "exclude") continue;
    if (a.kind === "connectors") {
      drift.push(`${a.file} needs disableClaudeAiConnectors updated`);
      continue;
    }
    for (const n of Object.keys(a.desired)) servers.add(`mcp:${n}`);
    drifted.add(a.kind === "claude" ? `claude:${a.cwd === null ? "user" : `local:${a.cwd}`}` : `${a.kind}:${a.file}`);
    drift.push(`${a.kind === "claude" ? `Claude ${a.claudeScope} scope` : a.file} needs MCP servers updated`);
  }
  for (const loc of ownedLocations(state)) {
    const at = locate(registry, agents, checkouts, loc);
    if (!at || drifted.has(loc)) continue;
    const wanted = new Set(effective(policy, at.agent, at.repo).mcp);
    for (const name of Object.keys(ownedAt(state, loc))) {
      if (!wanted.has(name)) continue;
      out.effect.push({ item: `mcp:${name}`, agent: at.agent, scope: at.scope, layer: "config", before: "enabled", after: "enabled", state: "unchanged" });
    }
  }

  const hooks = await renderManagedHooks({ policy, registry, agents, state: structuredClone(state), launch: ctx.launch, library: repo, platform: ctx.deps.platform, dryRun: true });
  out.needsYou.push(...hooks.needsYou);
  drift.push(...hooks.drift);
  for (const o of hooks.outcomes) {
    if (o.kind === "failed") continue;
    const item = `hook:${o.name}`;
    const seen = o.kind === "added" ? "absent" : "on";
    if (o.kind === "unchanged") out.effect.push({ item, agent: o.agent, scope: "user", layer: "config", before: seen, after: seen, state: "unchanged" });
    else pending(item, o.agent, "user", seen, `${item} needs its entry ${o.kind === "added" ? "written" : o.kind === "removed" ? "removed" : "updated"} in ${o.file}`);
  }

  const nativePlan = planNative(policy, state, ctx.env);
  out.needsYou.push(...nativePlan.needsYou);
  for (const a of nativePlan.actions) pending(`source:${a.alias}`, a.agent, "user", OBSERVED_BEFORE[a.op], `source:${a.alias} needs a native ${a.op} in ${agentLabel(a.agent)}`);
  const diffs: string[] = [];
  let followSync = false;
  for (const [alias, def] of Object.entries(policy.sources)) {
    const item = `source:${alias}`;
    const pin7 = def.pin.slice(0, 7);
    out.effect.push({ item, agent: "all", scope: "user", layer: "source", before: pin7, after: pin7, state: "unchanged" });
    const behind = await commitsBehind(alias, def.pin, def.ref);
    const changed = behind ? await changedSkillFolders(alias, def.pin, def.ref, def.skillsPath) : [];
    const skillsText = changed.length ? `; changed skills: ${changed.join(", ")}` : "";
    if (def.follow) {
      const reason = `${item} follows ${def.ref} at ${pin7}${behind ? `; the next sync moves it ${plural(behind, "commit")} forward${skillsText}` : ""}`;
      out.unchanged.push({ items: [item], reason_code: "source_follows", reason, text: `${reason}.` });
      if (behind) followSync = true;
    } else if (behind) {
      out.needsYou.push({ reason_code: "source_behind", action: `${item} is ${plural(behind, "commit")} behind ${def.ref}${skillsText}.` });
      diffs.push(`${NAME} source diff ${alias}`);
    }
    for (const agent of NATIVE_AGENTS) {
      const id = def.native[agent];
      const lever = registry[agent]?.nativeInstall;
      if (!id || !lever || !agents.includes(agent) || sourceMode(policy, alias, agent) !== "flat" || !explain(policy, item, agent, null).visible) continue;
      if (state.keys[`native:${alias}:${agent}`] === undefined && observeNative(lever, id).present) {
        out.needsYou.push({
          reason_code: "native_and_flat",
          agent,
          action: `${agentLabel(agent)} has its own install of ${id} while ${item} is linked flat for it, so its skills show up twice. Remove it in ${agentLabel(agent)} or switch ${agent} to native mode.`,
        });
      }
    }
  }

  // A9: an entry that asks for more than an [external] entry allows. An entry restricts its item outside its reach.
  const owned = new Set([...[...listLibrary(repo).keys()].map((n) => `skill:${n}`), ...Object.keys(policy.mcp).map((n) => `mcp:${n}`)]);
  const inventory = readInventories(repo);
  const external = externalUnion(inventory);
  for (const [item, reach] of Object.entries(policy.reach).sort(([a], [b]) => a.localeCompare(b))) {
    const ask = { verb: sameReach(reach, everywhere()) ? "give" as const : "only" as const, items: expandItems(policy, [item]) };
    const refusal = checkControl(ask, external, owned);
    if (!refusal) continue;
    const where = `${POLICY_FILE} ${entryName(entryRef(item)!)}`;
    out.effect.push({ item: refusal.item, agent: "all", scope: "everywhere", layer: "external", before: refusal.state, after: refusal.state, state: "unchanged" });
    out.needsYou.push({
      reason_code: "external_read_only", agent: "all", scope: "everywhere",
      action: `${where} asks to ${refusal.verb === "give" ? "give" : "limit"} ${refusal.item}, but ${externalLabel(inventory, refusal.entry)} records it as a ${refusal.source_kind}. ${refusal.owner_action}.`,
    });
  }

  if (fmtPolicy(text) !== text) {
    out.unchanged.push(note("policy_unformatted", `${POLICY_FILE} is not in fmt order. Run ${NAME} fmt to sort it`));
  }

  if (drift.length) {
    out.unchanged.push({ items: [], reason_code: "config_drift", reason: `${POLICY_FILE} requires changes that are not rendered: ${drift.slice(0, 3).join("; ")}${drift.length > 3 ? `; +${drift.length - 3} more` : ""}.` });
    out.needsYou.push({ reason_code: "config_drift", action: "Render the current policy." });
  } else {
    out.unchanged.push(note("in_sync", `Checked ${plural(skills.size, "skill")} and ${plural(servers.size, "MCP server")}. All match ${POLICY_FILE}. Live state was not checked`));
  }
  const syncable = followSync || out.needsYou.some((n) => n.reason_code !== "source_behind");
  out.next = [...(syncable ? [`${NAME} sync`] : []), ...diffs];
  return out;
}

// A11: what a sync would do, computed by the same planners, with no writes.
export async function planSync(deps: SyncDeps, opts: { scope: "here" | "all"; withCwd?: boolean }): Promise<Result> {
  const ctx = context({ ...opts, quiet: false }, deps);
  const out: Result = { status: "planned", changed: [], effect: [], unchanged: [], needsYou: [], next: [], changedText: "Nothing. This is a dry run." };
  const loaded = readDevice();
  if (!("device" in loaded)) {
    out.status = "refused";
    out.needsYou.push(loaded.result as NeedsYou);
    out.next = [`${NAME} install-device`];
    return out;
  }
  const device = loaded.device;
  let text: string;
  let state: State;
  try {
    text = readFileSync(join(device.repo, POLICY_FILE), "utf8");
    state = loadState();
  } catch (e) {
    out.status = "refused";
    out.needsYou.push({ reason_code: "policy_unreadable", action: `Could not read ${POLICY_FILE} or the ownership state (${safeMessage(e)}); fix it, then retry.` });
    return out;
  }
  const parsed = parsePolicyAt(device.repo, text);
  if (parsed.errors.length) {
    out.status = "refused";
    out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${parsed.errors[0]!.message}); fix it, then sync again.` });
    return out;
  }
  const policy = parsed.policy;
  const registry = loadRegistry(policy, ctx.env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const { scoped, here: start, checkouts, needsYou: unreadable } = await planningInputs(ctx, device, state, out.unchanged);
  out.needsYou.push(...unreadable);
  const here = opts.scope === "here" ? start : null;
  const planned: Effect["state"] = "planned";
  const row = (item: string, agent: string, scope: string, layer: string, before: string, after: string) =>
    out.effect.push({ item, agent, scope, layer, before, after, state: planned });

  for (const c of await scanIntake(scoped, registry, ctx.now(), { state })) {
    if (c.kind !== "adopt") {
      if (c.needsYou) out.needsYou.push(c.needsYou);
      continue;
    }
    for (const agent of c.agents) {
      row(`skill:${c.name}`, agent, "user", "source", "harness folder", "library link");
      row(`skill:${c.name}`, agent, "user", "policy", "unselected", "given");
    }
    out.unchanged.push(note("planned_adoption", `${NAME} would adopt skill:${c.name} into the library and give it to everywhere`));
  }
  const cap = await capture(device, text, { state: structuredClone(state), env: ctx.env, checkouts, getSecret: ctx.getSecret, setSecret: async () => undefined });
  out.needsYou.push(...cap.needsYou, ...cap.conflicts.map((c) => ({ reason_code: c.reason_code, agent: c.agent, scope: c.scope, action: c.action })));
  for (const e of cap.effects) row(e.item, e.agent, e.scope, "policy", e.before, e.after);

  const plannerScope = opts.scope === "all" ? "all" : here?.path ?? ctx.cwd;
  const plugins = pluginStates(policy, scoped, state, ctx.env);
  const links = await planLinks(policy, scoped, plannerScope, state, ctx.env, plugins);
  out.needsYou.push(...links.needsYou);
  const inHere = (p: string) => !here || here.worktrees.some((w) => p === w || p.startsWith(`${w}${sep}`));
  const userRoots = new Set(agents.flatMap((a) => registry[a]!.skillRoots.user.map((r) => realOr(expandHome(r.path)))));
  for (const a of links.actions) {
    if (a.kind === "exclude") continue;
    const wait = pendingLink(a, state);
    if (!wait) continue;
    if (a.kind === "link") {
      if (!inHere(a.path) && !userRoots.has(realOr(dirname(a.path)))) continue;
      for (const agent of a.agents) row(`skill:${a.skill}`, agent, a.scope, "config", "absent", "linked");
    } else {
      if (!inHere(a.path) && !userRoots.has(realOr(dirname(a.path)))) continue;
      for (const agent of readersOf(registry, agents, dirname(a.path))) row(`skill:${a.skill}`, agent, "user", "config", "linked", "absent");
    }
  }
  const checkActions = async (actions: OverrideAction[], scope: string) => {
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      const { wait, writes, needsYou } = await checkOverride(a, state);
      out.needsYou.push(...needsYou);
      if (!wait) continue;
      if (a.kind === "plugin") {
        for (const w of a.want) row(w.item, a.agent, scope, "config", "outdated", writes ? (w.on ? "enabled" : "disabled") : "outdated");
        for (const r of a.restore) row(r.item, a.agent, scope, "config", "outdated", "observed");
        continue;
      }
      const agent = a.kind === "codex" ? "codex"
        : a.kind === "json" && a.scope === "user" ? a.agent
        : agents.find((id) => [registry[id]!.hideRepoCopy?.file, registry[id]!.skillHide?.file].some((f) => f && a.file.endsWith(`${sep}${f}`))) ?? "all";
      for (const entry of a.entries) {
        const on = a.kind === "json" && a.on?.includes(entry);
        row(`skill:${entry}`, agent, scope, "config", on ? "hidden" : "shown", on ? "shown" : "hidden");
      }
    }
  };
  if (opts.scope === "all") await checkActions(planUserOverrides(policy, state, ctx.env), "user");
  // sync plans the user scope's plugin files at every scope, so the dry run does too.
  const userPlugins = await planPlugins({ policy, inventory: plugins.inventory, registry, agents, state, checkout: null, env: ctx.env });
  out.needsYou.push(...userPlugins.needsYou);
  out.unchanged.push(...userPlugins.unchanged);
  await checkActions(userPlugins.actions, "user");
  for (const co of checkouts) {
    const ov = await planOverrides(policy, scoped, co, state, ctx.env, plugins);
    const pl = await planPlugins({ policy, inventory: plugins.inventory, registry, agents, state, checkout: co, env: ctx.env });
    out.needsYou.push(...ov.needsYou, ...pl.needsYou);
    out.unchanged.push(...pl.unchanged);
    await checkActions([...ov.actions, ...pl.actions], `repo:${co.identity ?? co.path}`);
  }
  const mcp = await planMcp(policy, scoped, plannerScope, state, { env: ctx.env, getSecret: ctx.getSecret });
  out.needsYou.push(...mcp.needsYou);
  for (const a of mcp.actions) {
    if (a.kind === "exclude") continue;
    if (a.kind === "connectors") {
      row("connectors", "claude", "user", "config", "on", "off");
      continue;
    }
    const loc = mcpLocation(a.kind, a.kind === "claude" ? a.cwd : a.file);
    const owned = new Set(Object.keys(ownedAt(state, loc)));
    const agent = a.kind === "claude" ? "claude"
      : agents.find((id) => {
        const m = registry[id]!.mcp;
        return (m.user && realOr(expandHome(m.user)) === realOr(a.file)) || (m.project && a.file.endsWith(`${sep}${m.project}`));
      }) ?? "all";
    for (const name of Object.keys(a.desired)) row(`mcp:${name}`, agent, a.scope, "config", owned.has(name) ? "outdated" : "absent", "enabled");
    const r = await previewMcp(a, state, false).catch(() => null);
    for (const name of r?.remove ?? []) row(`mcp:${name}`, agent, a.scope, "config", "enabled", "absent");
  }

  const nativePlan = planNative(policy, state, ctx.env);
  out.needsYou.push(...nativePlan.needsYou);
  for (const a of nativePlan.actions) row(`source:${a.alias}`, a.agent, "user", "config", OBSERVED_BEFORE[a.op], OBSERVED_AFTER[a.op]);

  out.unchanged.push(note("dry_run", `${POLICY_FILE} and harness files. --dry-run writes nothing`));
  out.next = [`${NAME} sync${opts.scope === "here" ? " --here" : ""}`];
  out.plannedExit = out.needsYou.length ? 1 : 0;
  return out;
}
