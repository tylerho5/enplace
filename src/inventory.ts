import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml, stringify } from "smol-toml";
import type { Device } from "./device.js";
import { replaceFileSync } from "./fsedit.js";
import { NAME } from "./name.js";
import type { External } from "./policy/types.js";

export interface PluginEntry {
  agent: "claude" | "codex" | "pi";
  id: string;
  name: string;
  marketplace: string | null;
  // managed: turned on by the organization's Claude policy
  scope: "user" | "project" | "managed";
  projects: string[];
  enabled: boolean;
  installPath: string | null;
  skills: string[];
  mcp: string[];
}

export interface DeviceInventory {
  device: string;
  observedAt: string;
  plugins: PluginEntry[];
  external: Record<string, External>;
}

export const DEVICES_DIR = "devices";
export const inventoryFile = (device: string) => `${DEVICES_DIR}/${device}.toml`;

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();
const AGENTS = ["claude", "codex", "pi"] as const;

function readPlugin(v: unknown): PluginEntry | null {
  if (!isTable(v) || typeof v.id !== "string" || typeof v.name !== "string") return null;
  const agent = AGENTS.find((a) => a === v.agent);
  if (!agent) return null;
  return {
    agent, id: v.id, name: v.name, marketplace: str(v.marketplace), scope: v.scope === "project" || v.scope === "managed" ? v.scope : "user",
    projects: strs(v.projects), enabled: v.enabled === true, installPath: str(v.install_path), skills: strs(v.skills), mcp: strs(v.mcp),
  };
}

function readExternal(v: unknown): External | null {
  if (!isTable(v)) return null;
  const e: External = { agents: strs(v.agents), provides: strs(v.provides) };
  for (const k of ["owner", "scope", "control"] as const) if (typeof v[k] === "string") e[k] = v[k];
  return e;
}

export function parseInventory(device: string, text: string): DeviceInventory {
  const doc = parseToml(text) as Table;
  const plugins = (Array.isArray(doc.plugins) ? doc.plugins : []).map(readPlugin).filter((p): p is PluginEntry => !!p);
  const external: Record<string, External> = {};
  for (const [k, v] of Object.entries(isTable(doc.external) ? doc.external : {})) {
    const e = readExternal(v);
    if (e) external[k] = e;
  }
  return { device: typeof doc.device === "string" ? doc.device : device, observedAt: str(doc.observed_at) ?? "", plugins, external };
}

export function readInventories(repo: string): Record<string, DeviceInventory> {
  let names: string[];
  try {
    names = readdirSync(join(repo, DEVICES_DIR)).filter((n) => n.endsWith(".toml")).sort();
  } catch {
    return {};
  }
  const out: Record<string, DeviceInventory> = {};
  for (const n of names) {
    const device = n.slice(0, -".toml".length);
    try {
      out[device] = parseInventory(device, readFileSync(join(repo, DEVICES_DIR, n), "utf8"));
    } catch {
      continue;
    }
  }
  return out;
}

const byKey = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function body(inv: DeviceInventory): Table {
  const plugins = [...inv.plugins]
    .sort((a, b) => (a.agent + "\0" + a.id < b.agent + "\0" + b.id ? -1 : 1))
    .map((p) => ({
      agent: p.agent, id: p.id, name: p.name, ...(p.marketplace !== null ? { marketplace: p.marketplace } : {}), scope: p.scope,
      projects: sorted(p.projects), enabled: p.enabled, ...(p.installPath !== null ? { install_path: p.installPath } : {}),
      skills: sorted(p.skills), mcp: sorted(p.mcp),
    }));
  const external = byKey(Object.fromEntries(Object.entries(inv.external).map(([k, e]) => [k, {
    ...(e.owner !== undefined ? { owner: e.owner } : {}), agents: sorted(e.agents), ...(e.scope !== undefined ? { scope: e.scope } : {}),
    provides: sorted(e.provides), ...(e.control !== undefined ? { control: e.control } : {}),
  }])));
  return { plugins, external };
}

// The observation time changes every sync, so it is written only along with a change in what was observed.
export function writeInventory(repo: string, inv: DeviceInventory): boolean {
  const file = join(repo, ...inventoryFile(inv.device).split("/"));
  const next = body(inv);
  const prev = (() => {
    try {
      return JSON.stringify(body(parseInventory(inv.device, readFileSync(file, "utf8"))));
    } catch {
      return null;
    }
  })();
  const empty = !inv.plugins.length && !Object.keys(inv.external).length;
  if (prev === JSON.stringify(next) || (prev === null && empty)) return false;
  mkdirSync(join(repo, DEVICES_DIR), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, stringify({ device: inv.device, observed_at: inv.observedAt, ...next }));
    replaceFileSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

const NATIVE_TREE = new RegExp(`[\\\\/]${NAME}[\\\\/]sources[\\\\/]([^\\\\/]+)[\\\\/]pins[\\\\/]`);

// The source alias of an install enplace made for a native-mode source; null for the agent's own plugins.
export function nativeSourceOf(p: Pick<PluginEntry, "id" | "marketplace">): string | null {
  if (p.marketplace?.startsWith(`${NAME}-`)) return p.marketplace.slice(NAME.length + 1);
  return NATIVE_TREE.exec(p.id)?.[1] ?? null;
}

// `<name>@<marketplace>` is the qualified form only when this device has that pair, as in checkItem.
export function installsOf(entries: PluginEntry[], name: string): PluginEntry[] | "ambiguous" {
  const own = entries.filter((p) => !nativeSourceOf(p));
  const at = name.lastIndexOf("@");
  const qualified = at > 0 && own.some((p) => p.name === name.slice(0, at) && p.marketplace === name.slice(at + 1));
  const hits = qualified ? own.filter((p) => `${p.name}@${p.marketplace}` === name) : own.filter((p) => p.name === name);
  return !qualified && new Set(hits.map((p) => p.marketplace)).size > 1 ? "ambiguous" : hits;
}

const SCOPE_RANK: Record<string, number> = { everywhere: 3, user: 2, project: 1 };

// Entries merge by key across devices: the wider scope wins, agents and provides are unioned.
// Skill names some device records as committed to a repo, so an entry for one parses on every device.
export const repoSkillNamesIn = (invs: Record<string, DeviceInventory>): string[] =>
  [...new Set(Object.entries(externalUnion(invs)).filter(([k]) => k.startsWith("repo-skills:"))
    .flatMap(([, e]) => e.provides).filter((i) => i.startsWith("skill:")).map((i) => i.slice("skill:".length)))].sort();

export const repoSkillNames = (repo: string): string[] => repoSkillNamesIn(readInventories(repo));

export function externalUnion(invs: Record<string, DeviceInventory>): Record<string, Readonly<External>> {
  const out: Record<string, External> = {};
  for (const inv of Object.values(invs)) {
    for (const [k, v] of Object.entries(inv.external)) {
      const p = out[k];
      if (!p) {
        out[k] = { ...v };
        continue;
      }
      const wider = (SCOPE_RANK[v.scope ?? ""] ?? 0) > (SCOPE_RANK[p.scope ?? ""] ?? 0) ? v : p;
      out[k] = { ...wider, agents: sorted([...p.agents, ...v.agents]), provides: sorted([...p.provides, ...v.provides]) };
    }
  }
  return byKey(out);
}

// The inventory files whose [external] table records key.
export const externalFiles = (invs: Record<string, DeviceInventory>, key: string): string[] =>
  Object.values(invs).filter((i) => key in i.external).map((i) => inventoryFile(i.device));

export function externalLabel(invs: Record<string, DeviceInventory>, key: string): string {
  const files = externalFiles(invs, key);
  return `[external."${key}"] in ${files.length > 1 ? `${files.slice(0, -1).join(", ")} and ${files.at(-1)}` : files[0] ?? DEVICES_DIR}`;
}

export const deviceExternal = (device: Pick<Device, "repo" | "device">): Record<string, Readonly<External>> =>
  readInventories(device.repo)[device.device]?.external ?? {};

export const deviceInventory = (device: Pick<Device, "repo" | "device">): DeviceInventory =>
  readInventories(device.repo)[device.device] ?? { device: device.device, observedAt: "", plugins: [], external: {} };
