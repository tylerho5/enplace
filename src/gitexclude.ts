export function mergeExclude(current: string, block: string[], marker: string): string {
  const esc = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const line = (word: string) => new RegExp(`# ${esc} ${word}(\\r?\\n|$)`, "g");
  const begins = [...current.matchAll(line("managed begin"))];
  const ends = [...current.matchAll(line("managed end"))];
  const b = begins[0];
  const e = ends[0];
  if (begins.length !== ends.length || begins.length > 1 || (b && e && e.index! < b.index!)) {
    throw new Error(`malformed ${marker} exclude block`);
  }
  const sorted = [...new Set(block)].sort();
  const render = (eol: string, withSep: boolean) =>
    `# ${marker} managed begin${eol}` +
    (withSep ? `# ${marker} separator inserted${eol}` : "") +
    sorted.map((l) => `${l}${eol}`).join("") +
    `# ${marker} managed end${eol}`;
  if (!b || !e) {
    if (block.length === 0) return current;
    const needsSep = current !== "" && !current.endsWith("\n");
    return current + (needsSep ? "\n" : "") + render("\n", needsSep);
  }
  const eol = b[1]!;
  let prefix = current.slice(0, b.index);
  const suffix = current.slice(e.index! + e[0].length);
  const inner = current.slice(b.index! + b[0].length, e.index);
  const hasSep = inner.startsWith(`# ${marker} separator inserted${eol}`);
  if (block.length === 0) {
    if (hasSep && prefix.endsWith("\n")) prefix = prefix.slice(0, -1);
    return prefix + suffix;
  }
  return prefix + render(eol, hasSep) + suffix;
}

export function blockLines(current: string, marker: string): string[] {
  const lines = current.split(/\r?\n/);
  const b = lines.indexOf(`# ${marker} managed begin`);
  const e = lines.indexOf(`# ${marker} managed end`);
  if (b < 0 || e < b) return [];
  return lines.slice(b + 1, e).filter((l) => l !== `# ${marker} separator inserted`);
}
