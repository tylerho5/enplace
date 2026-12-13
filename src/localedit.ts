import { isDeepStrictEqual } from "node:util";
import { FormatError, parseJson, parseTomlText } from "./agents/mcpserver.js";
import { setPath } from "./jsonedit.js";
import { NAME } from "./name.js";

// One chunk of your edit to a tracked file: the value at `path` in the committed file (`was`) and in yours (`now`).
// undefined means absent. `text` carries a TOML table as you wrote it, so a replay keeps its comments and layout.
export interface LocalEdit {
  path: string[];
  was: unknown;
  now: unknown;
  text?: string;
}

export interface Conflict {
  path: string[];
  yours: unknown;
  repo: unknown;
}

interface Format {
  diff(committed: string, disk: string): LocalEdit[];
  valueAt(text: string, path: string[]): unknown;
  put(text: string, e: LocalEdit): string;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function jsonRoot(text: string): Record<string, unknown> {
  const v = parseJson(text);
  if (!isObj(v)) throw new FormatError("not a JSON object");
  return v;
}

const MEMBER = "[]";
const isPrim = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
const primArray = (v: unknown): v is unknown[] => Array.isArray(v) && v.every(isPrim);

// Recurses where both sides hold an object, so each edit is the smallest value that differs.
// Arrays of plain values diff as sets: one edit per added or removed element, at [...arrayPath, "[]", JSON of the element].
function jsonDiff(a: unknown, b: unknown, path: string[], out: LocalEdit[]) {
  if (isDeepStrictEqual(a, b)) return;
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) jsonDiff(a[k], b[k], [...path, k], out);
    return;
  }
  if ((primArray(a) || a === undefined) && (primArray(b) || b === undefined) && (a?.length || b?.length)) {
    const x = a ?? [];
    const y = b ?? [];
    const has = (arr: unknown[], v: unknown) => arr.some((u) => isDeepStrictEqual(u, v));
    for (const v of x) if (!has(y, v)) out.push({ path: [...path, MEMBER, JSON.stringify(v)], was: v, now: undefined });
    for (const v of y) if (!has(x, v)) out.push({ path: [...path, MEMBER, JSON.stringify(v)], was: undefined, now: v });
    return;
  }
  out.push({ path, was: a, now: b });
}

function jsonValueAt(text: string, path: string[]): unknown {
  let v: unknown = jsonRoot(text);
  for (let i = 0; i < path.length; i++) {
    if (path[i] === MEMBER && Array.isArray(v)) {
      const el = JSON.parse(path[i + 1]!) as unknown;
      return v.some((u) => isDeepStrictEqual(u, el)) ? el : undefined;
    }
    v = isObj(v) ? v[path[i]!] : undefined;
  }
  return v;
}

const json: Format = {
  diff(committed, disk) {
    const out: LocalEdit[] = [];
    jsonDiff(jsonRoot(committed), jsonRoot(disk), [], out);
    return out;
  },
  valueAt: jsonValueAt,
  put(text, e) {
    const at = e.path.length - 2;
    if (at < 0 || e.path[at] !== MEMBER) return setPath(text, e.path, e.now);
    const arrPath = e.path.slice(0, at);
    const cur = jsonValueAt(text, arrPath);
    const arr = Array.isArray(cur) ? cur : [];
    const el = JSON.parse(e.path[at + 1]!) as unknown;
    const without = arr.filter((u) => !isDeepStrictEqual(u, el));
    const next = e.now === undefined ? without : without.length < arr.length ? arr : [...arr, el];
    return setPath(text, arrPath, next);
  },
};

const BEGIN = `# ${NAME} managed region begin`;
const END = `# ${NAME} managed region end`;
const HEADER = /^\s*\[(?!\[)([^\]]*)\]\s*(#.*)?$/;

interface Block {
  path: string[];
  start: number;
  end: number;
  text: string;
  value: unknown;
}

const bare = (l: string) => l.replace(/\r?\n$/, "");

function tablePath(inner: string): string[] {
  const path: string[] = [];
  let v: unknown = parseTomlText(`[${inner}]\n`);
  while (isObj(v) && Object.keys(v).length === 1) {
    const k = Object.keys(v)[0]!;
    path.push(k);
    v = v[k];
  }
  return path;
}

// The tables outside enplace's region, each as the lines that hold it; the lines before the first table are the root.
function tomlBlocks(text: string): { lines: string[]; blocks: Map<string, Block> } {
  const lines = text.split(/(?<=\n)/);
  const blocks = new Map<string, Block>();
  let cur: { path: string[]; start: number } | null = { path: [], start: 0 };
  const close = (end: number) => {
    if (!cur) return;
    const body = lines.slice(cur.start, end).join("");
    let value: unknown = parseTomlText(body);
    for (const k of cur.path) value = isObj(value) ? value[k] : undefined;
    const key = JSON.stringify(cur.path);
    if (blocks.has(key)) throw new FormatError(`[${cur.path.join(".")}] appears twice, so ${NAME} cannot tell your edit apart`);
    blocks.set(key, { path: cur.path, start: cur.start, end, text: body, value: value ?? {} });
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = bare(lines[i]!).trim();
    if (l === BEGIN) {
      close(i);
      while (i < lines.length && bare(lines[i]!).trim() !== END) i++;
      continue;
    }
    if (l.startsWith("[[")) throw new FormatError(`it uses an array of tables ([[...]]), which ${NAME} cannot split`);
    const m = HEADER.exec(l);
    // Lines between the region and the next table belong to a table inside the region, which is enplace's.
    if (!m) continue;
    close(i);
    cur = { path: tablePath(m[1]!), start: i };
  }
  close(lines.length);
  return { lines, blocks };
}

const toml: Format = {
  diff(committed, disk) {
    const a = tomlBlocks(committed).blocks;
    const b = tomlBlocks(disk).blocks;
    const out: LocalEdit[] = [];
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      const was = a.get(k);
      const now = b.get(k);
      const empty = (x: Block | undefined) => x === undefined || (x.path.length === 0 && isDeepStrictEqual(x.value, {}));
      if (empty(was) && empty(now)) continue;
      if (was && now && isDeepStrictEqual(was.value, now.value)) continue;
      out.push({ path: (was ?? now)!.path, was: was?.value, now: now?.value, ...(now ? { text: now.text } : {}) });
    }
    return out;
  },
  valueAt: (text, path) => tomlBlocks(text).blocks.get(JSON.stringify(path))?.value,
  put(text, e) {
    const { lines, blocks } = tomlBlocks(text);
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    let body = (e.text ?? "").replace(/\r?\n/g, eol);
    if (body && !body.endsWith(eol)) body += eol;
    const at = blocks.get(JSON.stringify(e.path));
    if (at) return [...lines.slice(0, at.start), body, ...lines.slice(at.end)].join("");
    if (e.now === undefined) return text;
    if (e.path.length === 0) return body + text;
    const lead = text === "" ? "" : text.endsWith("\n") ? eol : eol + eol;
    return text + lead + body.replace(/(\r?\n\s*)+$/, eol);
  },
};

const formatOf = (file: string): Format => (/\.toml$/i.test(file) ? toml : json);

export const supported = (file: string) => /\.(json|toml)$/i.test(file);

// Your edits: where the file on disk differs from the committed one, less the paths enplace's own writes changed.
// A new object of yours that holds enplace's paths splits into one edit per entry, less enplace's.
export function localEdits(file: string, committed: string, disk: string, ours: readonly string[][] = []): LocalEdit[] {
  const out: LocalEdit[] = [];
  for (const e of formatOf(file).diff(committed, disk)) {
    if (ours.some((p) => overlaps(p, e.path) && p.length <= e.path.length)) continue;
    expand(e.path, e.was, e.now, ours.filter((p) => p.length > e.path.length && overlaps(p, e.path)), out, e);
  }
  return out;
}

function expand(path: string[], was: unknown, now: unknown, inside: string[][], out: LocalEdit[], e: LocalEdit) {
  if (!inside.length) {
    out.push(path === e.path ? e : { path, was, now });
    return;
  }
  if (!isObj(now) || !(was === undefined || isObj(was))) return;
  for (const k of Object.keys(now)) {
    const sub = inside.filter((p) => p[path.length] === k);
    if (sub.some((p) => p.length === path.length + 1)) continue;
    expand([...path, k], (was as Record<string, unknown> | undefined)?.[k], now[k], sub, out, e);
  }
}

export const changedPaths = (file: string, before: string, after: string): string[][] =>
  formatOf(file).diff(before, after).map((e) => e.path);

export const overlaps = (a: readonly string[], b: readonly string[]) => {
  const n = Math.min(a.length, b.length);
  return a.slice(0, n).every((k, i) => k === b[i]);
};

// Puts your edits on a newer committed file. Where the repo changed the same value, the repo's value stays.
export function replay(file: string, text: string, edits: readonly LocalEdit[]): { text: string; edits: LocalEdit[]; conflicts: Conflict[] } {
  const f = formatOf(file);
  const kept: LocalEdit[] = [];
  const conflicts: Conflict[] = [];
  for (const e of edits) {
    const cur = f.valueAt(text, e.path);
    if (isDeepStrictEqual(cur, e.now)) continue;
    if (!isDeepStrictEqual(cur, e.was)) {
      conflicts.push({ path: e.path, yours: e.now, repo: cur });
      continue;
    }
    text = f.put(text, e);
    kept.push(e);
  }
  return { text, edits: kept, conflicts };
}
