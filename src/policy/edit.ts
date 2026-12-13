import { parse as parseToml, stringify } from "smol-toml";
import { NAME } from "../name.js";
import { readReach } from "./parse.js";
import { deny, give, only, reachFields, sameReach, tidyReach, type Target } from "./reach.js";
import { REACH_KEYS, REPO_COPY, parseItemId, type McpDef, type Policy, type Reach, type SkillSettings, type SourceFields, type Verb } from "./types.js";

const EXTERNAL_COMMENT = /^#\s*4\s*·\s*External/;

const FAMILY_RANK: Record<string, number> = {
  groups: 0.5, skills: 1, mcp: 1.1, hook: 1.15, sources: 1.25, plugins: 1.27, agents: 1.3, exports: 3.5, external: 4,
};

// Tables whose keys are entries, one per line, which fmt sorts.
const ENTRY_TABLES = new Set(["groups", "skills", "plugins", "exports"]);

interface Block {
  family: string;
  sub?: string;
  array: boolean;
  header: number;
  end: number;
  contentEnd: number;
}

interface Entry {
  key: string;
  start: number;
  end: number;
}

export type Value = string | boolean | number | Value[] | { [k: string]: Value | undefined };

function lex(line: string): { code: string; delta: number } {
  let quote = "";
  let delta = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return { code: line.slice(0, i), delta };
    else if (c === "[" || c === "{") delta++;
    else if (c === "]" || c === "}") delta--;
  }
  return { code: line, delta };
}

function splitKeyPath(path: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote = "";
  for (const c of path) {
    if (quote) {
      if (c === quote) quote = "";
      else cur += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ".") { parts.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  parts.push(cur.trim());
  return parts;
}

function scanBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let depth = 0;
  lines.forEach((line, i) => {
    const { code, delta } = lex(line);
    const t = code.trim();
    if (depth === 0 && t.startsWith("[")) {
      const m = /^(\[\[?)\s*(.+?)\s*\]\]?$/.exec(t);
      if (m) {
        const [family, ...rest] = splitKeyPath(m[2]!);
        const prev = blocks[blocks.length - 1];
        if (prev) prev.end = i;
        blocks.push({
          family: family!, array: m[1] === "[[", header: i, end: lines.length, contentEnd: i,
          ...(rest.length ? { sub: rest.join(".") } : {}),
        });
        return;
      }
    }
    depth = Math.max(0, depth + delta);
    const cur = blocks[blocks.length - 1];
    if (cur && t !== "") cur.contentEnd = i;
  });
  return blocks;
}

function scanEntries(lines: string[], block: Block): Entry[] {
  const entries: Entry[] = [];
  let depth = 0;
  let open: Entry | undefined;
  for (let i = block.header + 1; i < block.end; i++) {
    const { code, delta } = lex(lines[i]!);
    if (depth === 0) {
      const m = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=/.exec(code);
      if (m) {
        open = { key: m[1]!.replace(/^["']|["']$/g, ""), start: i, end: i };
        entries.push(open);
      } else open = undefined;
    }
    if (open) open.end = i;
    depth = Math.max(0, depth + delta);
  }
  return entries;
}

const commentRunStart = (lines: string[], idx: number) => {
  while (idx > 0 && lines[idx - 1]!.trim().startsWith("#")) idx--;
  return idx;
};

const bareKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const scalar = (v: string | boolean | number) => stringify({ v }).replace(/^v = /, "").trimEnd();

function render(v: Value): string {
  if (Array.isArray(v)) return `[${v.map(render).join(", ")}]`;
  if (typeof v === "object") {
    const parts = Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${bareKey(k)} = ${render(x!)}`);
    return parts.length ? `{ ${parts.join(", ")} }` : "{}";
  }
  return scalar(v);
}

// on = [...] puts one rectangle per line.
const renderOn = (rects: Value[], indent: string) => `[\n${rects.map((r) => `${indent}  ${render(r)},`).join("\n")}\n${indent}]`;

function renderInline(v: Record<string, Value | undefined>): string {
  const parts = Object.entries(v).filter(([, x]) => x !== undefined)
    .map(([k, x]) => `${bareKey(k)} = ${k === "on" && Array.isArray(x) && x.length ? renderOn(x, "") : render(x!)}`);
  return parts.length ? `{ ${parts.join(", ")} }` : "{}";
}

class Doc {
  lines: string[];
  private readonly cr: string;

  constructor(text: string) {
    this.lines = text.split("\n");
    this.cr = text.includes("\r\n") ? "\r" : "";
  }

  get text() { return this.lines.join("\n"); }
  mk(...ls: string[]) { return ls.flatMap((l) => l.split("\n")).map((l) => l + this.cr); }
  blocks() { return scanBlocks(this.lines); }
  splice(at: number, remove: number, ...ls: string[]) { this.lines.splice(at, remove, ...this.mk(...ls)); }

  private eof() {
    return this.lines[this.lines.length - 1] === "" ? this.lines.length - 1 : this.lines.length;
  }

  insertTable(rank: number, tableLines: string[], same: (b: Block) => boolean) {
    const blocks = this.blocks();
    const sameBlocks = blocks.filter(same);
    const last = sameBlocks[sameBlocks.length - 1];
    if (last) {
      const blankBefore = last.header > 0 && this.lines[last.header - 1]!.trim() === "";
      this.splice(last.contentEnd + 1, 0, ...(blankBefore ? [""] : []), ...tableLines);
      return;
    }
    const starts = blocks
      .filter((b) => (FAMILY_RANK[b.family] ?? 0) > rank)
      .map((b) => commentRunStart(this.lines, b.header));
    if (rank < 4) {
      const ext = this.lines.findIndex((l) => EXTERNAL_COMMENT.test(l));
      if (ext >= 0) starts.push(ext);
    }
    const before = starts.length > 0;
    const at = before ? Math.min(...starts) : this.eof();
    const lead = at > 0 && this.lines[at - 1]!.trim() !== "";
    this.splice(at, 0, ...(lead ? [""] : []), ...tableLines, ...(before ? [""] : []));
  }

  tableBlock(family: string, sub?: string) {
    return this.blocks().find((b) => !b.array && b.family === family && b.sub === sub);
  }

  upsertEntry(family: string, key: string, value: string) {
    const block = this.tableBlock(family);
    if (!block) {
      this.insertTable(FAMILY_RANK[family]!, [`[${family}]`, `${bareKey(key)} = ${value}`], (b) => !b.array && b.family === family && b.sub === undefined);
      return;
    }
    const entries = scanEntries(this.lines, block);
    this.setKey(block, entries, key, value, true);
  }

  // inOrder: a new key goes before the first greater key when the entries are already sorted, so a sorted table stays sorted.
  // before: a new key goes above this entry instead of at the end.
  setKey(block: Block, entries: Entry[], key: string, value: string, inOrder = false, before?: Entry) {
    const existing = entries.find((e) => e.key === key);
    if (existing) {
      const first = this.lines[existing.start]!;
      const prefix = /^\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=\s*/.exec(first)![0];
      const lastLine = this.lines[existing.end]!;
      const code = lex(lastLine).code;
      const comment = code.length < lastLine.length ? lastLine.slice(code.trimEnd().length).replace(/\r$/, "") : "";
      this.lines.splice(existing.start, existing.end - existing.start + 1, ...this.mk(`${prefix}${value}${comment}`));
      return;
    }
    const ref = entries[entries.length - 1];
    const col = ref ? /^\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*(?==)/.exec(this.lines[ref.start]!)![0].length : 0;
    const k = bareKey(key);
    const sorted = entries.every((e, i) => i === 0 || entries[i - 1]!.key <= e.key);
    const next = inOrder && sorted ? entries.find((e) => e.key > key) : undefined;
    const at = before ? commentRunStart(this.lines, before.start) : next ? commentRunStart(this.lines, next.start) : block.contentEnd + 1;
    this.splice(at, 0, `${k.length < col ? k.padEnd(col) : `${k} `}= ${value}`);
  }

  removeKey(block: Block, key: string) {
    const e = scanEntries(this.lines, block).find((x) => x.key === key);
    if (e) this.lines.splice(e.start, e.end - e.start + 1);
  }

  removeLines(start: number, end: number) {
    this.lines.splice(start, end - start + 1);
    if (start > 0 && this.lines[start - 1]!.trim() === "" && this.lines[start]?.trim() === "") this.lines.splice(start, 1);
  }

  // The value of one inline entry, as parsed TOML.
  inlineValue(e: Entry): Record<string, Value> | undefined {
    try {
      const doc = parseToml(this.lines.slice(e.start, e.end + 1).map((l) => lex(l).code).join("\n")) as Record<string, unknown>;
      const v = Object.values(doc)[0];
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Value>) : undefined;
    } catch {
      return undefined;
    }
  }
}

const TABLE_OF = { skill: "skills", plugin: "plugins", mcp: "mcp", hook: "hook", source: "sources" } as const;

// Writes an item's reach onto its entry and leaves every other key as it is. null removes the entry, which leaves the
// item unmanaged. A new skill or plugin entry is created; an MCP server, hook or source must already be defined.
export function setReach(text: string, item: string, reach: Reach | null): string {
  const parsed = parseItemId(item);
  if (!parsed) throw new Error(`bad item id "${item}"; use skill:, mcp:, hook:, source: or plugin:`);
  const family = TABLE_OF[parsed.kind];
  const fields = reach ? reachFields(reach) : null;
  const doc = new Doc(text);
  if (parsed.kind === "mcp" && !reach) return removeTable(text, "mcp", parsed.name);
  if (parsed.kind === "hook" && !reach) return removeTable(text, "hook", parsed.name);
  if (parsed.kind === "source" && !reach) return writeSource(text, parsed.name, null);
  const block = doc.tableBlock(family, parsed.name);
  if (block && !fields) {
    doc.removeLines(block.header, block.contentEnd);
    return doc.text;
  }
  if (block) {
    for (const k of REACH_KEYS) {
      const v = fields![k];
      if (v === undefined) doc.removeKey(doc.tableBlock(family, parsed.name)!, k);
      else {
        const b = doc.tableBlock(family, parsed.name)!;
        doc.setKey(b, scanEntries(doc.lines, b), k, k === "on" && Array.isArray(v) && v.length ? renderOn(v, "") : render(v));
      }
    }
    return doc.text;
  }
  const table = doc.tableBlock(family);
  const entry = table && scanEntries(doc.lines, table).find((e) => e.key === parsed.name);
  if (!fields) {
    if (entry) doc.removeLines(entry.start, entry.end);
    return doc.text;
  }
  if (!entry && parsed.kind === "mcp") throw new Error(`${item} is not defined; run ${NAME} mcp set ${parsed.name} to define it`);
  if (!entry && (parsed.kind === "hook" || parsed.kind === "source")) throw new Error(`${item} is not defined; add [${family}.${bareKey(parsed.name)}] first`);
  const current = entry ? doc.inlineValue(entry) ?? {} : {};
  const rest = Object.fromEntries(Object.entries(current).filter(([k]) => !(REACH_KEYS as readonly string[]).includes(k)));
  doc.upsertEntry(family, parsed.name, renderInline({ ...rest, ...fields }));
  return doc.text;
}

// Writes an item's repo_copy reach onto its existing entry and leaves every other key as it is; null removes the key.
export function setRepoCopy(text: string, item: string, reach: Reach | null): string {
  const parsed = parseItemId(item);
  if (!parsed) throw new Error(`bad item id "${item}"`);
  const family = TABLE_OF[parsed.kind];
  const value = reach ? (reachFields(reach) as Record<string, Value | undefined>) : undefined;
  const doc = new Doc(text);
  const block = doc.tableBlock(family, parsed.name);
  if (block) {
    if (value) doc.setKey(block, scanEntries(doc.lines, block), REPO_COPY, render(value as Value));
    else doc.removeKey(block, REPO_COPY);
    return doc.text;
  }
  const table = doc.tableBlock(family);
  const entry = table && scanEntries(doc.lines, table).find((e) => e.key === parsed.name);
  if (!entry) {
    if (!reach) return text;
    throw new Error(`${item} has no entry; give it one first`);
  }
  const current = doc.inlineValue(entry) ?? {};
  if (!value && !(REPO_COPY in current)) return text;
  const { [REPO_COPY]: _old, ...rest } = current;
  doc.upsertEntry(family, parsed.name, renderInline({ ...rest, ...(value ? { [REPO_COPY]: value as Value } : {}) }));
  return doc.text;
}

export function setGroup(text: string, name: string, repos: string[] | null): string {
  const doc = new Doc(text);
  if (repos) {
    doc.upsertEntry("groups", name, render(repos));
    return doc.text;
  }
  const table = doc.tableBlock("groups");
  const entry = table && scanEntries(doc.lines, table).find((e) => e.key === name);
  if (entry) doc.removeLines(entry.start, entry.end);
  return doc.text;
}

export function defineItem(text: string, id: string, def: SkillSettings | McpDef): string {
  const parsed = parseItemId(id);
  if (!parsed || (parsed.kind !== "skill" && parsed.kind !== "mcp")) throw new Error(`bad item id "${id}"; use skill: or mcp:`);
  const doc = new Doc(text);
  if (parsed.kind === "mcp") {
    defineMcp(doc, parsed.name, def as McpDef);
    return doc.text;
  }
  const table = doc.tableBlock("skills");
  const entry = table && scanEntries(doc.lines, table).find((e) => e.key === parsed.name);
  const current = entry ? doc.inlineValue(entry) ?? {} : {};
  const reach = Object.fromEntries(Object.entries(current).filter(([k]) => keepKey(k)));
  doc.upsertEntry("skills", parsed.name, renderInline({ ...(def as Record<string, Value>), ...reach }));
  return doc.text;
}

const keepKey = (k: string) => (REACH_KEYS as readonly string[]).includes(k) || k === REPO_COPY;

function defineMcp(doc: Doc, name: string, def: McpDef) {
  const { native, ...rest } = def;
  const want = Object.entries(rest).filter(([, v]) => v !== undefined) as [string, Value][];
  const subtables = Object.entries(native ?? {}).flatMap(([agent, t]) => [
    "", `[mcp.${bareKey(name)}.native.${bareKey(agent)}]`, ...Object.entries(t).map(([k, v]) => `${bareKey(k)} = ${render(v as Value)}`),
  ]);
  // Sub-tables are rewritten from the definition; a hand-written [mcp.<name>.oauth] would also clash with the inline value.
  for (const b of doc.blocks().filter((b) => !b.array && b.family === "mcp" && b.sub?.startsWith(`${name}.`)).reverse()) {
    doc.removeLines(b.header, b.contentEnd);
  }
  const block = doc.tableBlock("mcp", name);
  if (!block) {
    const header = `[mcp.${bareKey(name)}]`;
    doc.insertTable(1.1, [header, ...want.map(([k, v]) => `${k} = ${render(v)}`), ...subtables], (b) => !b.array && b.family === "mcp");
    return;
  }
  const keep = new Set(want.map(([k]) => k));
  for (const e of scanEntries(doc.lines, block).reverse()) {
    if (!keep.has(e.key) && !keepKey(e.key)) doc.lines.splice(e.start, e.end - e.start + 1);
  }
  const fresh = () => doc.blocks().find((b) => !b.array && b.family === "mcp" && b.sub === name)!;
  for (const [k, v] of want) doc.setKey(fresh(), scanEntries(doc.lines, fresh()), k, render(v));
  if (subtables.length) doc.splice(fresh().contentEnd + 1, 0, ...subtables);
}

// Writes the named definition keys of an existing [mcp.<name>] table, and removes a key whose value is undefined.
// Every other key, the reach keys and the native sub-tables stay as written.
export function setMcpFields(text: string, name: string, fields: Record<string, Value | undefined>): string {
  const doc = new Doc(text);
  const find = () => doc.tableBlock("mcp", name)!;
  if (!doc.tableBlock("mcp", name)) {
    const table = doc.tableBlock("mcp");
    const inline = !!table && scanEntries(doc.lines, table).some((e) => e.key === name);
    throw new Error(inline ? `mcp.${bareKey(name)} is written inline under [mcp]; change it by hand` : `mcp:${name} is not defined`);
  }
  const dotted = scanEntries(doc.lines, find()).find((e) => Object.keys(fields).some((k) => e.key.startsWith(`${k}.`)));
  if (dotted) throw new Error(`mcp.${bareKey(name)} sets ${dotted.key} as a dotted key; change it by hand`);
  // A hand-written [mcp.<name>.oauth] would clash with the inline value.
  if ("oauth" in fields) {
    for (const b of doc.blocks().filter((x) => !x.array && x.family === "mcp" && x.sub === `${name}.oauth`).reverse()) doc.removeLines(b.header, b.contentEnd);
  }
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) {
      doc.removeKey(find(), k);
      continue;
    }
    const entries = scanEntries(doc.lines, find());
    doc.setKey(find(), entries, k, render(v), false, entries.find((e) => keepKey(e.key)));
  }
  return doc.text;
}

export const removeMcp = (text: string, name: string): string => removeTable(text, "mcp", name);

// Removes a definition table such as [mcp.<name>] or [hook.<name>], its sub-tables, and the inline form under the family table.
function removeTable(text: string, family: "mcp" | "hook", name: string): string {
  const doc = new Doc(text);
  const hits = doc.blocks().filter((b) => !b.array && b.family === family && (b.sub === name || b.sub?.startsWith(`${name}.`)));
  for (const b of hits.reverse()) doc.removeLines(b.header, b.contentEnd);
  const table = doc.tableBlock(family);
  const inline = table && scanEntries(doc.lines, table).find((e) => e.key === name);
  if (inline) doc.removeLines(inline.start, inline.end);
  return doc.text;
}

// Sets [agents.<id>.mcp] ignore; an empty list removes the key, and the table too when dropEmpty and nothing else is in it.
export function setMcpIgnore(text: string, agent: string, names: string[], dropEmpty: boolean): string {
  const doc = new Doc(text);
  const parent = doc.tableBlock("agents", agent);
  if (parent && scanEntries(doc.lines, parent).some((e) => e.key === "mcp" || e.key.startsWith("mcp."))) {
    throw new Error(`[agents.${agent}] sets mcp inline; add ignore there by hand`);
  }
  const sub = `${agent}.mcp`;
  const block = doc.tableBlock("agents", sub);
  if (!names.length) {
    if (!block) return text;
    const entry = scanEntries(doc.lines, block).find((e) => e.key === "ignore");
    if (entry) doc.lines.splice(entry.start, entry.end - entry.start + 1);
    const left = doc.tableBlock("agents", sub)!;
    if (dropEmpty && !scanEntries(doc.lines, left).length) doc.removeLines(left.header, left.contentEnd);
    return doc.text;
  }
  if (!block) {
    doc.insertTable(FAMILY_RANK["agents"]!, [`[agents.${bareKey(agent)}.mcp]`, `ignore = ${render(names)}`], (b) => !b.array && b.family === "agents");
    return doc.text;
  }
  doc.setKey(block, scanEntries(doc.lines, block), "ignore", render(names));
  return doc.text;
}

const SOURCE_KEYS = ["repo", "ref", "follow", "pin", "skills_path", "pick", "exclude", "modes", "native", "adopt"] as const;

function sourceEntries(def: SourceFields): [string, Value][] {
  const value: Record<(typeof SOURCE_KEYS)[number], Value | undefined> = {
    repo: def.repo, ref: def.ref, follow: def.follow ? true : undefined, pin: def.pin, skills_path: def.skillsPath, pick: def.pick,
    exclude: def.exclude.length ? def.exclude : undefined,
    modes: Object.keys(def.modes).length ? def.modes : undefined,
    native: Object.keys(def.native).length ? def.native : undefined,
    adopt: def.adopt ? true : undefined,
  };
  return SOURCE_KEYS.flatMap((k) => (value[k] === undefined ? [] : [[k, value[k]] as [string, Value]]));
}

// Writes a source's fields; its reach keys stay as they are, and a new source starts with none, which reaches everywhere.
export function writeSource(text: string, alias: string, def: SourceFields | null): string {
  const doc = new Doc(text);
  const block = doc.tableBlock("sources", alias);
  if (!def) {
    if (block) doc.removeLines(block.header, block.contentEnd);
    return doc.text;
  }
  const want = sourceEntries(def);
  const find = () => doc.blocks().find((b) => !b.array && b.family === "sources" && b.sub === alias)!;
  if (!block) {
    const width = Math.max(...want.map(([k]) => k.length));
    doc.insertTable(
      FAMILY_RANK["sources"]!,
      [`[sources.${bareKey(alias)}]`, ...want.map(([k, v]) => `${k.padEnd(width)} = ${render(v)}`)],
      (b) => !b.array && b.family === "sources",
    );
    return doc.text;
  }
  const keep = new Set(want.map(([k]) => k));
  for (const e of scanEntries(doc.lines, block).reverse()) {
    if (!keep.has(e.key) && !keepKey(e.key)) doc.lines.splice(e.start, e.end - e.start + 1);
  }
  for (const [k, v] of want) doc.setKey(find(), scanEntries(doc.lines, find()), k, render(v));
  return doc.text;
}

// An empty skills map removes the repo's entry.
export function setExport(text: string, repo: string, skills: Record<string, string>): string {
  const doc = new Doc(text);
  if (!Object.keys(skills).length) {
    const table = doc.tableBlock("exports");
    const entry = table && scanEntries(doc.lines, table).find((e) => e.key === repo);
    if (entry) doc.removeLines(entry.start, entry.end);
    return doc.text;
  }
  doc.upsertEntry("exports", repo, render(skills));
  return doc.text;
}

// Removes the [external] section an older build kept in the policy; device observations live in devices/<device>.toml.
export function stripExternal(text: string): string {
  const doc = new Doc(text);
  const blocks = doc.blocks().filter((b) => b.family === "external");
  const comment = () => doc.lines.findIndex((l) => EXTERNAL_COMMENT.test(l));
  if (!blocks.length && comment() < 0) return text;
  for (const b of blocks.reverse()) doc.removeLines(b.header, b.contentEnd);
  if (comment() >= 0) doc.removeLines(comment(), comment());
  while (doc.lines.length > 1 && doc.lines.at(-1)!.trim() === "" && doc.lines.at(-2)!.trim() === "") doc.lines.pop();
  return doc.text;
}

const compareKeys = (a: string[], b: string[]) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
};

const trimBlank = (ls: string[]) => {
  const out = [...ls];
  while (out.length && out[out.length - 1]!.trim() === "") out.pop();
  return out;
};

// Sorts tables by family then name, with a table's leading comments moving with it.
function sortTables(doc: Doc) {
  const blocks = doc.blocks();
  if (!blocks.length || blocks.some((b) => b.array)) return;
  const rank = (b: Block) => FAMILY_RANK[b.family] ?? 2;
  const chunks = blocks.map((b) => ({ b, start: commentRunStart(doc.lines, b.header), key: [b.family, ...(b.sub ? splitKeyPath(b.sub) : [])] }));
  const sorted = [...chunks].sort((x, y) => rank(x.b) - rank(y.b) || compareKeys(x.key, y.key));
  if (sorted.every((c, i) => c === chunks[i])) return;
  const body = new Map(chunks.map((c, i) => [c, trimBlank(doc.lines.slice(c.start, i + 1 < chunks.length ? chunks[i + 1]!.start : doc.lines.length))]));
  const blank = doc.mk("")[0]!;
  const out = doc.lines.slice(0, chunks[0]!.start);
  sorted.forEach((c, i) => out.push(...body.get(c)!, ...(i + 1 < sorted.length ? [blank] : [])));
  doc.lines = [...out, ...(doc.lines[doc.lines.length - 1] === "" ? [""] : [])];
}

function sortEntries(doc: Doc) {
  for (const block of doc.blocks().filter((b) => !b.array && !b.sub && ENTRY_TABLES.has(b.family))) {
    const entries = scanEntries(doc.lines, block);
    if (entries.length < 2) continue;
    const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    if (sorted.every((e, i) => e === entries[i])) continue;
    const starts = entries.map((e) => commentRunStart(doc.lines, e.start));
    const first = starts[0]!;
    const last = entries[entries.length - 1]!.end;
    // A comment run right above an entry moves with it; any other line between two entries stays with the one before.
    const piece = new Map(entries.map((e, i) => [e, doc.lines.slice(starts[i]!, i + 1 < entries.length ? starts[i + 1]! : e.end + 1).filter((l) => l.trim() !== "")]));
    doc.lines.splice(first, last - first + 1, ...sorted.flatMap((e) => piece.get(e)!));
  }
}

// fmt: sorts tables and entries, drops empty rectangles and duplicate list members, and changes nothing else.
export function fmtPolicy(text: string): string {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(text) as Record<string, unknown>;
  } catch {
    return text;
  }
  const table = (k: string) => (doc[k] && typeof doc[k] === "object" ? (doc[k] as Record<string, unknown>) : {});
  const groups = Object.fromEntries(Object.entries(table("groups")).filter(([, v]) => Array.isArray(v))) as Record<string, string[]>;
  let out = text;
  for (const [family, kind] of [["skills", "skill"], ["mcp", "mcp"], ["hook", "hook"], ["sources", "source"], ["plugins", "plugin"]] as const) {
    for (const [key, v] of Object.entries(table(family))) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const entry = v as Record<string, unknown>;
      const copy = entry[REPO_COPY];
      if (copy && typeof copy === "object" && !Array.isArray(copy)) {
        const r = readReach(copy as Parameters<typeof readReach>[0], key, groups, () => undefined);
        if (r && !sameReach(tidyReach(r), r)) out = setRepoCopy(out, `${kind}:${key}`, tidyReach(r));
      }
      if (!REACH_KEYS.some((k) => entry[k] !== undefined)) continue;
      const reach = readReach(entry, key, groups, () => undefined);
      if (!reach) continue;
      const tidy = tidyReach(reach);
      if (!sameReach(tidy, reach)) out = setReach(out, `${kind}:${key}`, tidy);
    }
  }
  const d = new Doc(out);
  sortEntries(d);
  sortTables(d);
  return d.text;
}

const VERB_OPS = { give, deny, only } as const;

// Applies give, deny or only to an item's entry as written, returning the new text and the policy with that reach.
export function editReach(text: string, policy: Policy, item: string, verb: Verb, target: Target): { text: string; policy: Policy } {
  const next = VERB_OPS[verb](policy.reach[item], target, policy.groups);
  if (sameReach(next, policy.reach[item])) return { text, policy };
  return { text: setReach(text, item, next), policy: { ...policy, reach: { ...policy.reach, [item]: next } } };
}

// The entry as written: an inline entry's own lines, or a table's header and its reach keys. null when there is none.
// whole: a server's table in full, with its sub-tables, instead of only its reach keys.
export function entrySource(text: string, item: string, whole = false): string | null {
  const parsed = parseItemId(item);
  if (!parsed) return null;
  const family = TABLE_OF[parsed.kind];
  const doc = new Doc(text);
  const clean = (ls: string[]) => ls.map((l) => l.replace(/\r$/, "")).join("\n").trim();
  const block = doc.tableBlock(family, parsed.name);
  if (block && whole) {
    const own = doc.blocks().filter((b) => !b.array && b.family === family && (b.sub === parsed.name || b.sub?.startsWith(`${parsed.name}.`)));
    return own.map((b) => clean(doc.lines.slice(b.header, b.contentEnd + 1).filter((l) => l.trim() !== ""))).join("\n");
  }
  if (block) {
    const keys = scanEntries(doc.lines, block).filter((e) => keepKey(e.key));
    return [clean([doc.lines[block.header]!]), ...keys.map((e) => clean(doc.lines.slice(e.start, e.end + 1)))].join(" ");
  }
  const table = doc.tableBlock(family);
  const entry = table && scanEntries(doc.lines, table).find((e) => e.key === parsed.name);
  return entry ? clean(doc.lines.slice(entry.start, entry.end + 1)) : null;
}
