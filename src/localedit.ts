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

// Recurses where both sides hold an object, so each edit is the smallest value that differs.
function jsonDiff(a: unknown, b: unknown, path: string[], out: LocalEdit[]) {
  if (isDeepStrictEqual(a, b)) return;
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) jsonDiff(a[k], b[k], [...path, k], out);
    return;
  }
  out.push({ path, was: a, now: b });
}

const json: Format = {
  diff(committed, disk) {
    const out: LocalEdit[] = [];
    jsonDiff(jsonRoot(committed), jsonRoot(disk), [], out);
    return out;
  },
  valueAt: (text, path) => path.reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), jsonRoot(text)),
  put: (text, e) => setPath(text, e.path, e.now),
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
export function localEdits(file: string, committed: string, disk: string, ours: readonly string[][] = []): LocalEdit[] {
  return formatOf(file).diff(committed, disk).filter((e) => !ours.some((p) => overlaps(p, e.path)));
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
