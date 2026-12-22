import { createHash } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { samePath } from "../memory/keys.js";
import { NAME } from "../name.js";
import { FormatError, hashes, parseTomlText, type McpFileCodec, type NativeServer, type Servers } from "./mcpserver.js";
import { envDir, type AgentDef, type Env } from "./registry.js";

export const codex = (env: Env): AgentDef => {
  const dir = envDir(env, "CODEX_HOME", "~/.codex");
  return {
    id: "codex",
    skillRoots: {
      user: [
        { path: "~/.agents/skills", kind: "family" },
        { path: `${dir}/skills`, kind: "specific" },
      ],
      project: [{ path: ".agents/skills", kind: "family" }],
    },
    mcp: { user: `${dir}/config.toml`, project: ".codex/config.toml", format: "codex-toml" },
    hideRepoCopy: { kind: "codex-skills-config", file: `${dir}/config.toml`, key: "skills.config", match: "skill-md-path" },
    // A trusted project's [mcp_servers.<name>] merges over the user entry; enabled = false switches it off there.
    mcpHide: { kind: "codex-mcp-enabled", file: ".codex/config.toml" },
    manualOnly: { kind: "yaml", file: "agents/openai.yaml", key: "policy.allow_implicit_invocation", value: "false" },
    reload: "session",
    loadsSkillsBeforeSessionHook: true,
    requiresProjectTrust: false,
    managedHooks: { dialect: "codex", path: `${dir}/hooks.json`, trust: { kind: "codex-hook-state", config: `${dir}/config.toml` } },
    hook: { kind: "codex-hook", file: `${dir}/hooks.json` },
    nativeInstall: { kind: "codex-plugin", config: `${dir}/config.toml` },
    instructions: { user: { dir, files: ["AGENTS.md", "AGENTS.override.md"] }, project: ["AGENTS.md", "AGENTS.override.md"] },
    pluginToggle: { kind: "codex-plugins", user: `${dir}/config.toml`, checkout: ".codex/config.toml" },
  };
};

const BEGIN = `# ${NAME} managed region begin`;
const END = `# ${NAME} managed region end`;
const PART = new RegExp(`^# ${NAME} part: (.+?)\\s*$`);
const line = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*(\\r?\\n|$)`, "gm");

export class CodexRegionError extends Error {}

interface Region {
  start: number;
  end: number;
  eol: string;
  parts: [string, string][];
}

function findRegion(text: string): Region | null {
  const begins = [...text.matchAll(line(BEGIN))];
  const ends = [...text.matchAll(line(END))];
  if (begins.length !== ends.length || begins.length > 1) throw new CodexRegionError(`malformed ${NAME} region in codex config`);
  const b = begins[0];
  const e = ends[0];
  if (!b || !e) return null;
  if (e.index! < b.index!) throw new CodexRegionError(`malformed ${NAME} region in codex config`);
  const parts: [string, string][] = [];
  for (const l of text.slice(b.index! + b[0].length, e.index).split(/\r?\n/)) {
    const m = PART.exec(l);
    if (m) parts.push([m[1]!, ""]);
    else if (parts.length) parts[parts.length - 1]![1] += `${l}\n`;
    else if (l.trim() !== "") throw new CodexRegionError(`${NAME} region in codex config has lines outside any part`);
  }
  return {
    start: b.index!,
    end: e.index! + e[0].length,
    eol: b[1] || "\n",
    parts: parts.map(([n, body]) => [n, body.replace(/\n+$/, "")]),
  };
}

export const readCodexRegion = (text: string): Record<string, string> =>
  Object.fromEntries(findRegion(text)?.parts ?? []);

// The stamp of a managed part is its normalized parse, so a reflow, a reordered key or a CRLF conversion
// inside the part is the same part (spec: formatting-only changes are treated as unchanged).
export const codexRawPartHash = (body: string): string => createHash("sha256").update(body.replace(/\s+$/, "")).digest("hex");

const canonical = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canonical);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
};

// Comments are content, not layout: a comment inside the part still counts as a hand edit.
function comments(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    let quote: string | null = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "#") {
        out.push(line.slice(i).trimEnd());
        break;
      }
    }
  }
  return out;
}

export function codexPartBody(body: string): string {
  const trimmed = body.replace(/\s+$/, "");
  try {
    const parsed = parseTomlText(trimmed) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const servers = parsed.mcp_servers;
    if (servers && typeof servers === "object") {
      out.mcp_servers = Object.fromEntries(
        Object.entries(servers as Record<string, NativeServer>).sort(([a], [b]) => a.localeCompare(b)).map(([n, s]) => [n, normalForm(s)]),
      );
    }
    const skills = parsed.skills as { config?: unknown[] } | undefined;
    if (skills && Array.isArray(skills.config)) {
      const entries = skills.config.map((c) => canonical(c) as Record<string, unknown>);
      out.skills = { config: entries.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
    }
    const shape = Object.keys(out).length === 0 ? canonical(parsed) : canonical(out);
    return JSON.stringify([shape, comments(trimmed)]);
  } catch {
    return trimmed;
  }
}

const normalForm = (s: NativeServer): NativeServer => {
  const o = { ...s };
  if (o.type === "stdio") delete o.type;
  for (const k of ["args", "env"]) {
    const v = o[k];
    if (Array.isArray(v) && v.length === 0) delete o[k];
    else if (typeof v === "object" && v !== null && Object.keys(v).length === 0) delete o[k];
  }
  return canonical(o) as NativeServer;
};

export const codexPartHash = (body: string): string => createHash("sha256").update(codexPartBody(body)).digest("hex");

export function replaceCodexPart(text: string, part: string, body: string): string {
  const region = findRegion(text);
  const parts = new Map(region?.parts ?? []);
  const trimmed = body.replace(/\s+$/, "");
  if (trimmed === "") parts.delete(part);
  else parts.set(part, trimmed);
  let next: string;
  if (parts.size === 0) {
    next = region ? text.slice(0, region.start) + text.slice(region.end) : text;
  } else {
    const eol = region?.eol ?? (text.includes("\r\n") ? "\r\n" : "\n");
    const block =
      `${BEGIN}${eol}` +
      [...parts].map(([n, b]) => `# ${NAME} part: ${n}${eol}${b.split("\n").join(eol)}${eol}`).join("") +
      `${END}${eol}`;
    if (region) next = text.slice(0, region.start) + block + text.slice(region.end);
    else next = text + (text !== "" && !text.endsWith("\n") ? eol : "") + block;
  }
  if (next === text) return text;
  try {
    parseTomlText(next);
  } catch (e) {
    throw new FormatError(`codex config would be ${(e as Error).message}`);
  }
  return next;
}

const HEADER = /^\s*\[\[?\s*(plugins|marketplaces)\s*[.\]]/;
const ANY_HEADER = /^\s*\[/;

// Moves [plugins.*] and [marketplaces.*] tables that `codex plugin add` left inside the region to just above it.
// Tables in the plugins part whose id is in ownedPlugins are enplace's own and stay.
export function repairCodexRegion(text: string, ownedPlugins: string[] = []): { text: string; moved: string[] } | null {
  let region: Region | null;
  try {
    region = findRegion(text);
  } catch {
    return null;
  }
  if (!region) return null;
  const lines = text.slice(region.start, region.end).split(/(?<=\n)/);
  const strip = (l: string) => l.replace(/\r?\n$/, "");
  const kept: string[] = [];
  const moved: string[] = [];
  const headers: string[] = [];
  let part = "";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const m = PART.exec(strip(l));
    if (m) part = m[1]!;
    const h = HEADER.exec(strip(l));
    const root = h?.[1];
    let foreign = false;
    if (root === "marketplaces") foreign = true;
    else if (root === "plugins") {
      let id: string | undefined;
      try {
        id = Object.keys((parseTomlText(strip(l)).plugins ?? {}) as object)[0];
      } catch {
        id = undefined;
      }
      foreign = part !== PLUGINS_PART || id === undefined || !ownedPlugins.includes(id);
    }
    if (!foreign) {
      kept.push(l);
      continue;
    }
    headers.push(strip(l).trim());
    let end = i + 1;
    while (end < lines.length && !ANY_HEADER.test(lines[end]!) && !PART.test(strip(lines[end]!)) && !lines[end]!.startsWith(END)) end++;
    if (end < lines.length && !ANY_HEADER.test(lines[end]!) && strip(lines[end]!) === "") end++;
    moved.push(...lines.slice(i, end));
    i = end - 1;
  }
  if (moved.length === 0) return null;
  const markerAt = (l: string) => PART.test(strip(l)) || l.startsWith(END);
  const body: string[] = [];
  for (const l of kept) {
    if (markerAt(l)) while (body.length && strip(body[body.length - 1]!).trim() === "" && !markerAt(body[body.length - 1]!)) body.pop();
    body.push(l);
  }
  const eol = region.eol;
  const before = text.slice(0, region.start);
  const lead = before === "" || /(\r?\n){2}$/.test(before) ? "" : (before.endsWith("\n") ? "" : eol) + eol;
  let tables = moved.join("");
  if (!tables.endsWith("\n")) tables += eol;
  const next = before + lead + tables + body.join("") + text.slice(region.end);
  try {
    parseTomlText(next);
  } catch {
    return null;
  }
  return { text: next, moved: headers };
}

export const SKILLS_PART = "skills-config";

export const skillsConfigBody = (skillMdPaths: string[]): string =>
  [...new Set(skillMdPaths)].sort().map((p) => `[[skills.config]]\npath = ${JSON.stringify(p)}\nenabled = false`).join("\n\n");

type SkillsConfig = { skills?: { config?: { path?: unknown; enabled?: unknown }[] } };
const skillPaths = (text: string, enabled: boolean): string[] =>
  ((parseTomlText(text) as SkillsConfig).skills?.config ?? [])
    .filter((c) => c.enabled === enabled && typeof c.path === "string").map((c) => c.path as string);
const disabledPaths = (text: string) => skillPaths(text, false);

// [[skills.config]] enabled = false entries written by hand, outside the managed region.
export function disabledOutsideRegion(text: string): string[] {
  const part = readCodexRegion(text)[SKILLS_PART];
  const mine = new Set(part ? disabledPaths(part) : []);
  return disabledPaths(text).filter((p) => !mine.has(p));
}

// Codex applies [[skills.config]] entries in file order and the last for a path wins, so an enabled one outside the region contradicts ours.
export const enabledOutsideRegion = (text: string): string[] => skillPaths(text, true);

const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const tomlValue = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(", ")}]`;
  if (typeof v === "object" && v !== null) return `{ ${Object.entries(v).map(([k, x]) => `${tomlKey(k)} = ${tomlValue(x)}`).join(", ")} }`;
  return typeof v === "string" ? JSON.stringify(v) : String(v);
};

export const mcpServersBody = (servers: Servers): string =>
  Object.keys(servers).sort().map((n) =>
    [`[mcp_servers.${tomlKey(n)}]`, ...Object.entries(servers[n]!).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`)].join("\n"),
  ).join("\n\n");

export const readCodexMcp = (text: string): Servers =>
  ((parseTomlText(text) as { mcp_servers?: Servers }).mcp_servers ?? {});

export function codexTrusted(configText: string, project: string): boolean {
  try {
    const t = parseToml(configText) as { projects?: Record<string, { trust_level?: unknown }> };
    return Object.entries(t.projects ?? {}).some(([key, v]) => samePath(key, project) && v?.trust_level === "trusted");
  } catch {
    return false;
  }
}

const MCP_PART = "mcp";
const MCP_DISABLED_PART = "mcp-disabled";

// Per-checkout off switch for a server defined at user scope: a trusted project's table merges over it.
export const disabledServersBody = (names: string[]): string =>
  [...new Set(names)].sort().map((n) => `[mcp_servers.${tomlKey(n)}]\nenabled = false`).join("\n\n");

export const readDisabledPart = (text: string): string[] => {
  const part = readCodexRegion(text)[MCP_DISABLED_PART];
  return part === undefined ? [] : Object.keys(readCodexMcp(part));
};

export const outsideRegion = (text: string): string[] => {
  const part = readCodexRegion(text)[MCP_PART];
  const mine = part ? readCodexMcp(part) : {};
  return Object.keys(readCodexMcp(text)).filter((n) => !(n in mine));
};

// Moves the region's definitions out as the file's own tables. Off switches stay, and one you changed throws.
export function releaseCodexRegion(text: string): string {
  let next = text;
  const freed: string[] = [];
  for (const [part, body] of Object.entries(readCodexRegion(text))) {
    if (part !== MCP_DISABLED_PART) {
      next = replaceCodexPart(next, part, "");
      freed.push(body);
    } else if (codexPartHash(body) !== codexPartHash(disabledServersBody(readDisabledPart(text)))) {
      throw new FormatError(`the ${NAME} region holds an off switch you changed`);
    }
  }
  if (!freed.length) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const gap = next === "" ? "" : next.endsWith("\n") ? eol : eol + eol;
  return next + gap + freed.join("\n\n").split("\n").join(eol) + eol;
}

// Stamp for a region whose every table is owned (adopted by capture), so render may rewrite it.
export function codexRegionStamp(text: string, owned: string[]): string | undefined {
  const part = readCodexRegion(text)[MCP_PART];
  if (part === undefined || !Object.keys(readCodexMcp(part)).every((n) => owned.includes(n))) return undefined;
  return codexPartHash(part);
}

export const codexMcpCodec: McpFileCodec = {
  blockOnHand: true,
  view(text, owned, stamp, hidden = []) {
    const raw = text ?? "";
    const part = readCodexRegion(raw)[MCP_PART];
    const current = hashes(readCodexMcp(raw));
    for (const n of hidden) delete current[n];
    const off = new Set(readDisabledPart(raw));
    return {
      current,
      owned,
      fixed: outsideRegion(raw).filter((n) => !off.has(n)),
      edited: part !== undefined && codexPartHash(part) !== stamp && codexRawPartHash(part) !== stamp,
      region: Object.keys(readCodexMcp(part ?? "")),
    };
  },
  hidden: (text) => readDisabledPart(text ?? ""),
  stamp(text) {
    const part = text === null ? undefined : readCodexRegion(text)[MCP_PART];
    return part === undefined ? undefined : codexPartHash(part);
  },
  write(text, w) {
    const raw = text ?? "";
    const off = new Set(readDisabledPart(raw));
    for (const n of w.hide?.remove ?? []) off.delete(n);
    for (const n of w.hide?.set ?? []) off.add(n);
    const outside = outsideRegion(raw).filter((n) => !off.has(n));
    // Write only what this run sets or what the region already holds: an owned server the user removed
    // elsewhere (an adopted table outside the region) must not be resurrected by a rebuild of the region.
    const region = readCodexMcp(readCodexRegion(raw)[MCP_PART] ?? "");
    const inRegion = new Set(Object.keys(region));
    // An owned server held back this run (its credential could not be read) keeps the entry it has.
    const mine = Object.fromEntries(Object.keys(w.own)
      .filter((n) => !outside.includes(n) && (w.desired[n]
        ? w.set.includes(n) || inRegion.has(n)
        : inRegion.has(n) && !w.remove.includes(n) && !(w.release ?? []).includes(n)))
      .map((n) => [n, w.desired[n] ?? region[n]!]));
    const freed = Object.fromEntries((w.release ?? []).filter((n) => inRegion.has(n) && !(n in mine)).map((n) => [n, region[n]!]));
    const withMcp = replaceCodexPart(raw, MCP_PART, mcpServersBody(mine));
    let next = replaceCodexPart(withMcp, MCP_DISABLED_PART, disabledServersBody([...off]));
    if (Object.keys(freed).length) {
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const body = mcpServersBody(freed).split("\n").join(eol);
      next = `${next}${next === "" || next.endsWith("\n") ? "" : eol}${next === "" ? "" : eol}${body}${eol}`;
    }
    if (w.strip?.length) next = removeCodexTables(next, w.strip);
    return next.trim() === "" && text !== null ? null : next;
  },
};

// Splits out the [mcp_servers.<name>] tables, and their subtables, that sit outside the enplace region.
function splitCodexTables(text: string, names: string[]): { kept: string; tables: string } {
  const keys = names.flatMap((n) => [JSON.stringify(n), `'${n}'`, ...(/^[A-Za-z0-9_-]+$/.test(n) ? [n] : [])]).map(reEscape).join("|");
  const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${keys})\\s*(?:\\.[^\\]]*)?\\]\\s*(#.*)?$`);
  let inRegion = false;
  let dropping = false;
  const kept: string[] = [];
  const tables: string[] = [];
  for (const l of text.split(/(?<=\n)/)) {
    const body = l.replace(/\r?\n$/, "").trim();
    if (body === BEGIN) inRegion = true;
    if (inRegion) {
      dropping = false;
      if (body === END) inRegion = false;
      kept.push(l);
      continue;
    }
    if (body.startsWith("[")) dropping = header.test(body);
    (dropping ? tables : kept).push(l);
  }
  return { kept: kept.join(""), tables: tables.join("") };
}

// The text of a server's tables outside the region, for putting a repo's definition back.
export const codexMcpTables = (text: string, name: string): string => splitCodexTables(text, [name]).tables;

// Drops [mcp_servers.<name>] tables, and their subtables, that sit outside the enplace region.
export function removeCodexTables(text: string, names: string[]): string {
  const next = splitCodexTables(text, names).kept;
  const left = outsideRegion(next).filter((n) => names.includes(n));
  if (left.length) throw new FormatError(`codex config defines ${left.map((n) => `mcp:${n}`).join(", ")} in a form ${NAME} cannot remove`);
  return next;
}

export const PLUGINS_PART = "plugins";

export const pluginsBody = (entries: { id: string; on: boolean }[]): string =>
  [...entries].sort((a, b) => a.id.localeCompare(b.id)).map((e) => `[plugins.${tomlKey(e.id)}]\nenabled = ${e.on}`).join("\n\n");

type PluginTables = Record<string, { enabled?: unknown }>;
export const readCodexPlugins = (text: string): PluginTables =>
  ((parseTomlText(text) as { plugins?: PluginTables }).plugins ?? {});

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Sets or clears `enabled` inside an existing [plugins."<id>"] table and leaves every other line alone.
export const setCodexPluginEnabled = (text: string, id: string, value: boolean | null): string =>
  setTableEnabled(text, "plugins", id, value, (t) => readCodexPlugins(t)[id]?.enabled);

// The same for a server's [mcp_servers.<name>] table outside the region: off in place, or back to the repo's value.
export const setCodexMcpEnabled = (text: string, name: string, value: boolean | null): string =>
  setTableEnabled(text, "mcp_servers", name, value, (t) => (readCodexMcp(t)[name] as { enabled?: unknown } | undefined)?.enabled);

function setTableEnabled(text: string, table: string, id: string, value: boolean | null, read: (text: string) => unknown): string {
  const keys = [JSON.stringify(id), `'${id}'`, ...(/^[A-Za-z0-9_-]+$/.test(id) ? [id] : [])].map(reEscape).join("|");
  const header = new RegExp(`^\\s*\\[\\s*${table}\\s*\\.\\s*(?:${keys})\\s*\\]\\s*(#.*)?$`);
  const lines = text.split(/(?<=\n)/);
  const body = (l: string) => l.replace(/\r?\n$/, "");
  const start = lines.findIndex((l) => header.test(body(l)));
  if (start < 0) throw new FormatError(`codex config has no [${table}.${tomlKey(id)}] table`);
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
  const at = lines.slice(start + 1, end).findIndex((l) => /^\s*enabled\s*=/.test(l));
  const idx = at < 0 ? -1 : start + 1 + at;
  const eol = /\r?\n$/.exec(lines[start]!)?.[0] ?? (text.includes("\r\n") ? "\r\n" : "\n");
  if (value === null) {
    if (idx >= 0) lines.splice(idx, 1);
  } else if (idx >= 0) {
    lines[idx] = `enabled = ${value}${/\r?\n$/.exec(lines[idx]!)?.[0] ?? ""}`;
  } else {
    if (!lines[start]!.endsWith("\n")) lines[start] += eol;
    lines.splice(start + 1, 0, `enabled = ${value}${eol}`);
  }
  const next = lines.join("");
  const got = read(next);
  if ((typeof got === "boolean" ? got : null) !== value) throw new FormatError(`codex config sets ${table}.${tomlKey(id)}.enabled in a form ${NAME} cannot edit`);
  return next;
}
