import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { CLAUDE_SPEC } from "./claude.js";
import { FILE_STORES } from "./files.js";
import { parseFileStore, parseInstructionSpec, parseStore, type InstructionSpec, type StoreSpec } from "./spec.js";

export interface MemoryConfig {
  central: { kind: "device"; device: string } | { kind: "remote"; url: string };
  mirror?: string;
  mirrorFallback?: { pollSeconds: number };
  devices: Record<string, { ssh?: string; bareRepo?: string }>;
  stores: StoreSpec[];
  instructions?: Record<string, InstructionSpec>;
  storeErrors: { id: string; error: string }[];
  excludePaths: string[];
  excludeFolders: string[];
  resolver?: { command: string[]; timeoutS: number };
  timing: { pushDebounceMs: number; pollSeconds: { hub: number; remote: number } };
}

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback);

export const hasUserinfo = (url: string): boolean => /^https?:\/\/[^/@?#]*@/i.test(url);

export const DEFAULT_EXCLUDE_PATHS = ["~/.t3/scratch/**", "/tmp/**", "/private/tmp/**", "/var/folders/**", "/private/var/folders/**", "%TEMP%/**"];

function parseCentral(v: unknown): MemoryConfig["central"] {
  const m = typeof v === "string" ? /^(device|remote):(.+)$/.exec(v) : null;
  if (!m) throw new Error('memory.toml: central must be "device:<name>" or "remote:<url>"');
  return m[1] === "device" ? { kind: "device", device: m[2]! } : { kind: "remote", url: m[2]! };
}

export function parseMemoryConfig(text: string): MemoryConfig {
  const t = parseToml(text) as Table;
  const central = parseCentral(t.central);

  const devices: MemoryConfig["devices"] = {};
  if (isTable(t.devices)) {
    for (const [name, d] of Object.entries(t.devices)) {
      if (!isTable(d)) continue;
      devices[name] = {
        ...(typeof d.ssh === "string" ? { ssh: d.ssh } : {}),
        ...(typeof d.bare_repo === "string" ? { bareRepo: d.bare_repo } : {}),
      };
    }
  }

  const stores: StoreSpec[] = [];
  const storeErrors: MemoryConfig["storeErrors"] = [];
  const tables = isTable(t.stores) ? t.stores : {};
  const attempt = (id: string, parse: () => StoreSpec) => {
    try {
      stores.push(parse());
    } catch (e) {
      storeErrors.push({ id, error: (e as Error).message });
    }
  };
  const builtin = new Set<string>(["claude", ...FILE_STORES.map((s) => s.id)]);
  if (tables.claude === undefined) stores.push(CLAUDE_SPEC);
  else attempt("claude", () => parseStore("claude", tables.claude, CLAUDE_SPEC));
  for (const [id, table] of Object.entries(tables)) if (!builtin.has(id)) attempt(id, () => parseStore(id, table));
  // The files store is set in a top-level [files] table: it is not memory, and versions that predate it ignore the table.
  for (const spec of FILE_STORES) {
    const table = spec.placement.from === "paths" ? t.files : tables[spec.id];
    if (spec.placement.from === "paths" && tables[spec.id] !== undefined) storeErrors.push({ id: spec.id, error: `set ${spec.id} in a top-level [files] table, not [stores.${spec.id}]` });
    if (table === undefined) stores.push(spec);
    else attempt(spec.id, () => parseFileStore(spec, table));
  }

  const instructions: Record<string, InstructionSpec> = {};
  if (t.instructions !== undefined) {
    if (!isTable(t.instructions)) throw new Error("memory.toml: [instructions] must be a table");
    for (const [id, table] of Object.entries(t.instructions)) {
      try {
        instructions[id] = parseInstructionSpec(id, table);
      } catch (e) {
        storeErrors.push({ id: `instructions.${id}`, error: (e as Error).message });
      }
    }
  }

  const listed = isTable(t.exclude) && isStrings(t.exclude.paths) ? t.exclude.paths : [];
  const dropped = new Set(listed.filter((p) => p.startsWith("!")).map((p) => p.slice(1)));
  const exclude = [...new Set([...DEFAULT_EXCLUDE_PATHS, ...listed])].filter((p) => !p.startsWith("!") && !dropped.has(p));
  const excludeFolders = isTable(t.exclude) && isStrings(t.exclude.folders) ? t.exclude.folders : [];
  const r = t.resolver;
  const resolver = isTable(r) && isStrings(r.command) && r.command.length > 0
    ? { command: r.command, timeoutS: num(r.timeout_s, 90) }
    : undefined;
  const timing = isTable(t.timing) ? t.timing : {};
  const poll = isTable(timing.poll_seconds) ? timing.poll_seconds : {};

  if (t.mirror_fallback !== undefined && typeof t.mirror_fallback !== "boolean") throw new Error("memory.toml: mirror_fallback must be true or false");
  const fallback = t.mirror_fallback === true;
  if (fallback) {
    if (central.kind !== "device") throw new Error('memory.toml: mirror_fallback needs central = "device:<name>"');
    if (typeof t.mirror !== "string") throw new Error("memory.toml: mirror_fallback needs a mirror URL");
    if (hasUserinfo(t.mirror)) throw new Error("memory.toml: mirror must not carry a username or token when mirror_fallback is on");
  }

  return {
    central,
    ...(typeof t.mirror === "string" ? { mirror: t.mirror } : {}),
    ...(fallback ? { mirrorFallback: { pollSeconds: num(timing.mirror_poll_seconds, 60) } } : {}),
    devices,
    stores,
    instructions,
    storeErrors,
    excludePaths: exclude,
    excludeFolders,
    ...(resolver ? { resolver } : {}),
    timing: {
      pushDebounceMs: num(timing.push_debounce_ms, 2000),
      pollSeconds: { hub: num(poll.hub, 5), remote: num(poll.remote, 15) },
    },
  };
}

export const loadMemoryConfig = (repo: string): MemoryConfig => parseMemoryConfig(readFileSync(join(repo, "memory.toml"), "utf8"));
