interface Member {
  key: string;
  start: number;
  valStart: number;
  valEnd: number;
}

interface Scan {
  open: number;
  close: number;
  members: Member[];
}

const WS = /\s/;

function skipString(t: string, i: number): number {
  for (i++; t[i] !== '"'; i++) if (t[i] === "\\") i++;
  return i + 1;
}

function skipValue(t: string, i: number): number {
  if (t[i] === '"') return skipString(t, i);
  if (t[i] === "{" || t[i] === "[") {
    let depth = 0;
    for (; i < t.length; i++) {
      if (t[i] === '"') i = skipString(t, i) - 1;
      else if (t[i] === "{" || t[i] === "[") depth++;
      else if (t[i] === "}" || t[i] === "]") if (--depth === 0) return i + 1;
    }
    return i;
  }
  while (i < t.length && !/[,}\]\s]/.test(t[i]!)) i++;
  return i;
}

function scan(t: string): Scan {
  const ws = (i: number) => {
    while (WS.test(t[i] ?? "x")) i++;
    return i;
  };
  const open = ws(0);
  const members: Member[] = [];
  let i = ws(open + 1);
  while (t[i] !== "}") {
    const end = skipString(t, i);
    const key = JSON.parse(t.slice(i, end)) as string;
    const valStart = ws(ws(end) + 1);
    const valEnd = skipValue(t, valStart);
    members.push({ key, start: i, valStart, valEnd });
    i = ws(valEnd);
    if (t[i] === ",") i = ws(i + 1);
  }
  return { open, close: i, members };
}

// Changes one top-level member of a JSON object text and leaves every other byte alone.
export const setMember = (text: string, key: string, value: unknown): string => setPath(text, [key], value);

// Same for a member nested in objects; missing parents are created.
export function setPath(text: string, path: string[], value: unknown): string {
  const step = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  return edit(text, path, value, text.includes("\n"), step, "");
}

function edit(text: string, path: string[], value: unknown, pretty: boolean, step: string, base: string): string {
  const { open, close, members } = scan(text);
  const [key, ...rest] = path as [string, ...string[]];
  // JSON.parse keeps the last of a duplicated key, so edit that member.
  const at = members.map((m) => m.key).lastIndexOf(key);
  if (rest.length) {
    const m = members[at];
    if (m && text[m.valStart] === "{") {
      return text.slice(0, m.valStart) + edit(text.slice(m.valStart, m.valEnd), rest, value, pretty, step, base + step) + text.slice(m.valEnd);
    }
    if (value === undefined) return text;
    value = rest.reduceRight<unknown>((v, k) => ({ [k]: v }), value);
  }
  const unit = base + step;
  const ser = (v: unknown) => (pretty ? JSON.stringify(v, null, step).split("\n").join(`\n${unit}`) : JSON.stringify(v));
  const member = `${JSON.stringify(key)}${pretty ? ": " : ":"}${value === undefined ? "" : ser(value)}`;
  if (at >= 0) {
    const m = members[at]!;
    if (value !== undefined) return text.slice(0, m.valStart) + ser(value) + text.slice(m.valEnd);
    const next = members[at + 1];
    const prev = members[at - 1];
    const removed = next
      ? text.slice(0, m.start) + text.slice(next.start)
      : prev ? text.slice(0, prev.valEnd) + text.slice(m.valEnd) : text.slice(0, open + 1) + text.slice(close);
    // An earlier duplicate would become the value readers see, so remove it too.
    return members.some((o, i) => i < at && o.key === key) ? edit(removed, path, value, pretty, step, base) : removed;
  }
  if (value === undefined) return text;
  const last = members[members.length - 1];
  if (!last) return text.slice(0, open + 1) + (pretty ? `\n${unit}${member}\n${base}` : member) + text.slice(close);
  return text.slice(0, last.valEnd) + (pretty ? `,\n${unit}${member}` : `,${member}`) + text.slice(last.valEnd);
}
