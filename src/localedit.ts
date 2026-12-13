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

// An entry enplace itself writes in a file: member `entry` of the object at `at`, or the element of the array at `at`
// whose identity is `entry`. The renderers record these in state; none of them ever counts as your edit.
export interface Owned {
  at: string[];
  entry: string;
}

interface Format {
  diff(committed: string, disk: string, owned: readonly Owned[]): LocalEdit[];
  valueAt(text: string, path: string[]): unknown;
  put(text: string, e: LocalEdit): string;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function jsonRoot(text: string): Record<string, unknown> {
  const v = parseJson(text);
  if (!isObj(v)) throw new FormatError("not a JSON object");
  return v;
}

export const overlaps = (a: readonly string[], b: readonly string[]) => {
  const n = Math.min(a.length, b.length);
  return a.slice(0, n).every((k, i) => k === b[i]);
};
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && overlaps(a, b);

// An element of a list enplace writes into, addressed as [...listPath, "[]", identity].
const ELEMENT = "[]";
// A list element is known by its value when plain, or by its `source` (as Pi's packages are).
const elementId = (v: unknown): string => (typeof v === "string" ? v : isObj(v) && typeof v.source === "string" ? v.source : JSON.stringify(v));
const asList = (v: unknown): unknown[] | null => (v === undefined ? [] : Array.isArray(v) ? v : null);

// Each edit is the smallest value that differs. It goes inside an object both sides hold, or one side lacks where
// enplace has entries; it goes element by element only into a list enplace writes into. Any other array is one value.
function jsonDiff(a: unknown, b: unknown, path: string[], owned: readonly Owned[], out: LocalEdit[]) {
  if (isDeepStrictEqual(a, b)) return;
  const x = asList(a);
  const y = asList(b);
  if (x && y && owned.some((o) => same(o.at, path))) {
    const mine = new Set(owned.filter((o) => same(o.at, path)).map((o) => o.entry));
    const find = (l: unknown[], id: string) => l.find((v) => elementId(v) === id);
    for (const id of new Set([...x, ...y].map(elementId))) {
      const was = find(x, id);
      const now = find(y, id);
      if (!mine.has(id) && !isDeepStrictEqual(was, now)) out.push({ path: [...path, ELEMENT, id], was, now });
    }
    return;
  }
  const holds = (v: unknown) => isObj(v) || v === undefined;
  const split = holds(a) && holds(b) && (isObj(a) && isObj(b) || owned.some((o) => overlaps(path, o.at) && path.length <= o.at.length));
  if (split) {
    const ao = isObj(a) ? a : {};
    const bo = isObj(b) ? b : {};
    for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) jsonDiff(ao[k], bo[k], [...path, k], owned, out);
    return;
  }
  out.push({ path, was: a, now: b });
}

function jsonValueAt(text: string, path: string[]): unknown {
  let v: unknown = jsonRoot(text);
  for (let i = 0; i < path.length; i++) {
    if (path[i] === ELEMENT) return Array.isArray(v) ? v.find((u) => elementId(u) === path[i + 1]) : undefined;
    v = isObj(v) ? v[path[i]!] : undefined;
  }
  return v;
}

const json: Format = {
  diff(committed, disk, owned) {
    const out: LocalEdit[] = [];
    jsonDiff(jsonRoot(committed), jsonRoot(disk), [], owned, out);
    return out.filter((e) => !owned.some((o) => overlaps([...o.at, o.entry], e.path) && e.path.length > o.at.length));
  },
  valueAt: jsonValueAt,
  put(text, e) {
    const at = e.path.length - 2;
    if (at < 0 || e.path[at] !== ELEMENT) return setPath(text, e.path, e.now);
    const listPath = e.path.slice(0, at);
    const cur = jsonValueAt(text, listPath);
    const list = Array.isArray(cur) ? [...cur] : [];
    const i = list.findIndex((v) => elementId(v) === e.path[at + 1]);
    if (e.now === undefined) {
      if (i >= 0) list.splice(i, 1);
    } else if (i >= 0) list[i] = e.now;
    else list.push(e.now);
    return setPath(text, listPath, list);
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
// The TOML parser makes null-prototype objects and dates, which never deep-equal an edit read back from state.
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v)) as unknown;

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

// A top-level key is a chunk at path [ROOT_KEY, name]; a table path never starts with this marker unless a table is quoted to look like it.
const ROOT_KEY = "#key";
const KEY_PART = `(?:[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|'[^']*')`;
const KEY_LINE = new RegExp(`^\\s*${KEY_PART}(?:\\s*\\.\\s*${KEY_PART})*\\s*=`);
const isRootKey = (p: readonly string[]) => p[0] === ROOT_KEY;
// A chunk's path as a person reads it: a top-level key by its name.
export const shownPath = (p: readonly string[]): string => (isRootKey(p) ? p.slice(1) : p).join(".");
const isComment = (l: string) => bare(l).trim().startsWith("#");

// One chunk per top-level key: its lines and the comment lines directly above. Null when the keys do not split cleanly,
// so the caller keeps the whole top-of-file block as one chunk.
function rootChunks(lines: string[], end: number, whole: unknown): Block[] | null {
  const starts: number[] = [];
  for (let i = 0; i < end; i++) if (KEY_LINE.test(lines[i]!)) starts.push(i);
  if (!starts.length) return null;
  const from = starts.map((s, n) => {
    let c = s;
    while (c > (n ? starts[n - 1]! + 1 : 0) && isComment(lines[c - 1]!)) c--;
    return c;
  });
  const out: Block[] = [];
  const merged: Record<string, unknown> = Object.create(null);
  for (let n = 0; n < starts.length; n++) {
    let e = n + 1 < starts.length ? from[n + 1]! : end;
    while (e > starts[n]! + 1 && (bare(lines[e - 1]!).trim() === "" || isComment(lines[e - 1]!))) e--;
    const body = lines.slice(from[n], e).join("");
    let one: unknown;
    try {
      one = parseTomlText(body);
    } catch {
      return null;
    }
    const keys = isObj(one) ? Object.keys(one) : [];
    if (keys.length !== 1 || keys[0]! in merged) return null;
    merged[keys[0]!] = (one as Record<string, unknown>)[keys[0]!];
    out.push({ path: [ROOT_KEY, keys[0]!], start: from[n]!, end: e, text: body, value: plain(merged[keys[0]!]) });
  }
  return isDeepStrictEqual(merged, whole) ? out : null;
}

// The tables outside enplace's region, each as the lines that hold it; the lines before the first table are the root,
// one chunk per top-level key (`split`), or one chunk for all of it when the keys do not split cleanly.
function tomlBlocks(text: string, perKey = true): { lines: string[]; blocks: Map<string, Block>; split: boolean } {
  const lines = text.split(/(?<=\n)/);
  const blocks = new Map<string, Block>();
  let split = true;
  let cur: { path: string[]; start: number } | null = { path: [], start: 0 };
  const close = (end: number) => {
    if (!cur) return;
    const body = lines.slice(cur.start, end).join("");
    let value: unknown = parseTomlText(body);
    for (const k of cur.path) value = isObj(value) ? value[k] : undefined;
    if (cur.path.length === 0 && isObj(value) && Object.keys(value).length) {
      const chunks = perKey ? rootChunks(lines, end, value) : null;
      if (chunks) {
        for (const c of chunks) blocks.set(JSON.stringify(c.path), c);
        cur = null;
        return;
      }
      split = false;
    }
    const key = JSON.stringify(cur.path);
    if (blocks.has(key)) throw new FormatError(`[${cur.path.join(".")}] appears twice, so ${NAME} cannot tell your edit apart`);
    blocks.set(key, { path: cur.path, start: cur.start, end, text: body, value: plain(value ?? {}) });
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
  return { lines, blocks, split };
}

const toml: Format = {
  diff(committed, disk, owned) {
    let { blocks: a, split } = tomlBlocks(committed);
    let { blocks: b, split: splitB } = tomlBlocks(disk);
    // Compare the top of both files the same way: key by key only when both files split.
    if (split !== splitB) {
      a = tomlBlocks(committed, false).blocks;
      b = tomlBlocks(disk, false).blocks;
    }
    const out: LocalEdit[] = [];
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      const was = a.get(k);
      const now = b.get(k);
      const empty = (x: Block | undefined) => x === undefined || (x.path.length === 0 && isDeepStrictEqual(x.value, {}));
      if (empty(was) && empty(now)) continue;
      if (was && now && isDeepStrictEqual(was.value, now.value)) continue;
      const path = (was ?? now)!.path;
      // A table that is one of enplace's entries, or sits inside one, is enplace's.
      if (owned.some((o) => path.length > o.at.length && overlaps([...o.at, o.entry], path))) continue;
      out.push({ path, was: was?.value, now: now?.value, ...(now ? { text: now.text } : {}) });
    }
    return out;
  },
  valueAt(text, path) {
    const { blocks } = tomlBlocks(text);
    const at = blocks.get(JSON.stringify(path));
    if (at) return at.value;
    const whole = blocks.get("[]")?.value;
    // This text keeps its top-level keys as one chunk, or you edited it as one: compare against what the other form holds.
    if (isRootKey(path)) return isObj(whole) && path[1]! in whole ? { "(top-level keys, not split)": whole } : undefined;
    if (path.length === 0) {
      const keys = [...blocks.values()].filter((b) => isRootKey(b.path));
      return keys.length ? Object.fromEntries(keys.map((b) => [b.path[1]!, b.value])) : undefined;
    }
    return undefined;
  },
  put(text, e) {
    const { lines, blocks } = tomlBlocks(text);
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    let body = (e.text ?? "").replace(/\r?\n/g, eol);
    if (body && !body.endsWith(eol)) body += eol;
    const at = blocks.get(JSON.stringify(e.path));
    if (at) return [...lines.slice(0, at.start), body, ...lines.slice(at.end)].join("");
    if (e.now === undefined) return text;
    const keys = [...blocks.values()].filter((b) => isRootKey(b.path)).sort((x, y) => x.start - y.start);
    if (isRootKey(e.path) || (e.path.length === 0 && keys.length)) {
      const rest = [...lines];
      // A whole-root edit lands where the first key chunk was; a new key goes after the last chunk, else at the top.
      const idx = e.path.length === 0 ? (keys[0]?.start ?? 0) : (keys.at(-1)?.end ?? 0);
      if (e.path.length === 0) for (const k of [...keys].reverse()) rest.splice(k.start, k.end - k.start);
      const glue = idx > 0 && !rest[idx - 1]!.endsWith("\n") ? eol : "";
      const gap = !keys.length && /^\s*\[/.test(rest[0] ?? "") ? eol : "";
      rest.splice(idx, 0, glue + body + gap);
      return rest.join("");
    }
    if (e.path.length === 0) return body + text;
    const lead = text === "" ? "" : text.endsWith("\n") ? eol : eol + eol;
    return text + lead + body.replace(/(\r?\n\s*)+$/, eol);
  },
};

const formatOf = (file: string): Format => (/\.toml$/i.test(file) ? toml : json);

export const supported = (file: string) => /\.(json|toml)$/i.test(file);

// Your edits: where the file on disk differs from the committed one, less the entries enplace writes there.
export const localEdits = (file: string, committed: string, disk: string, owned: readonly Owned[] = []): LocalEdit[] =>
  formatOf(file).diff(committed, disk, owned);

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
