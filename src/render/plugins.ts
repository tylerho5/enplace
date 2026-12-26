import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codexTrusted } from "../agents/codex.js";
import { projectTrusted, type AgentDef, type Env } from "../agents/registry.js";
import { expandHome, type Checkout } from "../device.js";
import { installsOf, nativeSourceOf, type DeviceInventory, type PluginEntry } from "../inventory.js";
import { NAME } from "../name.js";
import { agentLabel, type NeedsYou } from "../output.js";
import { effective, sourceMode } from "../policy/resolve.js";
import { parseItemId, type Policy } from "../policy/types.js";
import { changedInCheckout } from "../sources/capture.js";
import { overlayGate, parkedReason } from "../overlay.js";
import type { State } from "../state.js";
import { excludeAction } from "./links.js";
import { PLUGIN_KEY, readOwned, type OverridePlan, type PluginWant } from "./overrides.js";
import { cellAt } from "./plugin-state.js";
import { names } from "../policy/reach.js";

export interface PluginPlanArgs {
  policy: Policy;
  inventory: DeviceInventory;
  registry: Record<string, AgentDef>;
  agents: string[];
  state: State;
  checkout: Checkout | null;
  env?: Env;
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

export async function planPlugins(args: PluginPlanArgs): Promise<OverridePlan> {
  const { policy, inventory, registry, agents, state, checkout: co } = args;
  const env = args.env ?? process.env;
  const plan: OverridePlan = { actions: [], needsYou: [], unchanged: [] };
  const scopeId = co ? `repo:${co.identity ?? co.path}` : "user";
  const said = new Set<string>();
  const need = (n: NeedsYou) => {
    const k = `${n.reason_code}\0${n.agent}\0${n.action}`;
    if (said.has(k)) return;
    said.add(k);
    plan.needsYou.push(n);
  };
  const absent = (item: string, agent: string) => {
    if (said.has(`absent\0${item}\0${agent}`)) return;
    said.add(`absent\0${item}\0${agent}`);
    plan.unchanged.push({
      items: [item], reason_code: "not_installed_here",
      reason: `${item} is not installed for ${agentLabel(agent)} on this device, so ${NAME} left ${scopeId === "user" ? "user scope" : scopeId} as it is`,
    });
  };
  const written: string[] = [];

  for (const a of agents) {
    const def = registry[a]!;
    const lever = def.pluginToggle;
    if (!lever) {
      if (co) continue;
      // Only an entry that names this agent asks it for something it cannot do.
      const naming = Object.keys(policy.reach).filter((i) => parseItemId(i)?.kind === "plugin" && names(policy.reach[i]!, a));
      for (const item of naming.sort()) {
        need({
          reason_code: "cannot_enforce", agent: a,
          action: `${agentLabel(a)} has no per-agent plugin switch, so ${NAME} cannot enforce ${item} for ${a}. Leave ${a} out of its entry.`,
        });
      }
      continue;
    }
    const entries = inventory.plugins.filter((p) => p.agent === a);
    const items: Record<string, string> = {};
    for (const p of entries) {
      const alias = nativeSourceOf(p);
      items[p.id] = alias ? `source:${alias}` : `plugin:${p.name}`;
    }
    const resolve = (item: string): PluginEntry[] | null => {
      const parsed = parseItemId(item)!;
      if (parsed.kind === "source") return entries.filter((p) => nativeSourceOf(p) === parsed.name);
      const hits = installsOf(entries, parsed.name);
      if (hits !== "ambiguous") return hits;
      need({
        reason_code: "ambiguous_plugin", agent: a, scope: scopeId,
        action: `More than one marketplace gives ${agentLabel(a)} ${item} on this device, so ${NAME} left it as it is. Name the plugin with its marketplace.`,
      });
      return null;
    };

    if (!co) {
      const eff = effective(policy, a, null).plugins;
      const want: PluginWant[] = [];
      for (const name of [...eff.on, ...eff.off]) {
        const item = `plugin:${name}`;
        const hits = resolve(item);
        if (!hits) continue;
        const users = hits.filter((p) => p.scope === "user");
        if (!users.length) absent(item, a);
        for (const p of users) want.push({ id: p.id, item, on: eff.on.includes(name) });
      }
      const here = new Set(entries.map((p) => p.id));
      const priors = Object.keys(state.keys).flatMap((k) => (k.startsWith(`pluginprior:${a}:`) ? [k.slice(`pluginprior:${a}:`.length)] : []));
      const restore = priors.filter((id) => here.has(id) && !want.some((w) => w.id === id)).map((id) => ({ id, item: items[id]!, on: false }));
      const drop = priors.filter((id) => !here.has(id));
      if (want.length || restore.length || drop.length) {
        plan.actions.push({ kind: "plugin", lever: lever.kind, agent: a, scope: "user", file: expandHome(lever.user), checkout: false, want, restore, drop, keep: [], items });
      }
      continue;
    }

    const want: PluginWant[] = [];
    const natives = Object.keys(policy.sources).filter((s) => sourceMode(policy, s, a) === "native").map((s) => `source:${s}`);
    const repoEff = effective(policy, a, co.identity).plugins;
    for (const item of [...[...repoEff.on, ...repoEff.off].map((n) => `plugin:${n}`), ...natives]) {
      const there = cellAt(policy, item, a, co.identity);
      const user = cellAt(policy, item, a, null);
      if (there === null || there === user) continue;
      const hits = resolve(item);
      if (!hits) continue;
      if (!hits.length) {
        absent(item, a);
        continue;
      }
      if (there === "on" && lever.kind === "pi-packages") {
        if (user === "off" || hits.some((p) => !p.enabled)) {
          need({
            reason_code: "cannot_enforce", agent: a, scope: scopeId,
            action: `Pi can turn ${item} on in one repo only by installing a project copy, and ${NAME} does not install plugins. Turn it on at user scope or change its entry.`,
          });
        }
        continue;
      }
      for (const p of hits) want.push({ id: p.id, item, on: there === "on" });
    }

    const key = PLUGIN_KEY[lever.kind];
    let codexSaid = false;
    for (const wt of co.worktrees) {
      const file = join(wt, lever.checkout);
      if (!want.length && !readOwned(state, file, key).length) continue;
      const trusted = lever.kind === "codex-plugins" ? codexTrusted(readText(expandHome(lever.user)), co.path) : !def.requiresProjectTrust || projectTrusted(def, wt, env);
      const gate = await overlayGate(wt, file, state, trusted);
      if (gate.kind === "refused") {
        need({ ...gate.needsYou, agent: a, scope: scopeId });
        continue;
      }
      if (gate.kind === "parked") {
        plan.unchanged.push({ items: [], reason_code: "overlay_parked", reason: parkedReason(file, gate.why) });
        continue;
      }
      if (gate.kind !== "skip") {
        const keep = changedInCheckout(state, lever.kind, file, want);
        for (const w of want.filter((x) => keep.includes(x.id))) {
          need({
            reason_code: "plugin_changed_in_checkout", agent: a, scope: scopeId,
            action: `${w.item} was changed in ${agentLabel(a)} in ${file} after ${NAME} turned it ${w.on ? "on" : "off"} there, so ${NAME} left it as it is. Change its entry to match, or set it back, then sync again.`,
          });
        }
        const overlay = gate.kind === "overlay" ? { worktree: gate.worktree, rel: gate.rel, base: gate.base } : undefined;
        plan.actions.push({
          kind: "plugin", lever: lever.kind, agent: a, scope: scopeId, file, checkout: true,
          want: want.filter((w) => !keep.includes(w.id)), restore: [], drop: [], keep, items, ...(overlay ? { overlay } : {}),
        });
        if (!overlay) written.push(file);
      }
      if (!want.length) continue;
      const names = [...new Set(want.map((w) => w.item))].join(", ");
      if (lever.kind === "codex-plugins" && !codexSaid && !codexTrusted(readText(expandHome(lever.user)), co.path)) {
        codexSaid = true;
        need({
          reason_code: "codex_untrusted", agent: a, scope: scopeId,
          action: `Codex ignores ${file} until it trusts ${co.path}, so ${names} stays as it is there. Open Codex there and trust the project.`,
        });
      }
      if (def.requiresProjectTrust && !projectTrusted(def, wt, env)) {
        need({
          reason_code: "pi_untrusted", agent: a, scope: scopeId,
          action: `${a} will not load ${file} until you trust ${wt}, so ${names} stays as it is there. Open ${a} there and answer Trust, or start it with --approve.`,
        });
      }
    }
  }

  if (co && written.length) plan.actions.push(await excludeAction(co, written));
  return plan;
}
