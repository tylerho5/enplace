// Runs in the browser and in tests: no imports. The server sends it as /prose.js next to /client.js.

// A run of CLI text: plain words, an ISO timestamp, or code. copy is true only for an enplace command that runs as written.
export type Span = { text: string } | { time: string } | { code: string; copy: boolean };

// Each command that runs, with its positional arguments as enplace --help prints them; a test keeps this in step with the CLI.
export const COMMANDS: Readonly<Record<string, string>> = {
  give: "<item>", only: "<item>", deny: "<item>", revoke: "<item>", fmt: "", ignore: "<item>", unignore: "<item>", new: "<skill>", adopt: "<path>",
  retire: "<skill>", install: "<repo-url>", "group add": "<name>", "group edit": "<name>", "group remove": "<name>", sync: "", "export-patch": "<skill>",
  status: "", park: "[files...]", login: "<server>", restore: "<server>", explain: "<item>", matrix: "", log: "", import: "", "install-device": "<repo-url>", "mcp set": "<name> [command...]",
  "source add": "<alias> <repo>", "source remove": "<alias>", "source on": "<alias>", "source off": "<alias>", "source mode": "<alias>",
  "source update": "<alias>", "source diff": "<alias>", "secret set": "<name>", "memory install": "<repo-url>", "memory sync": "", "memory status": "",
  "memory check-store": "<id>", "memory conflicts list": "", "memory conflicts show": "<conflict>", "memory conflicts resolve": "<conflict>",
  "memory rm": "<path>", "memory deleted": "", "memory restore": "<path>",
  "files add": "<paths...>", "files remove": "<paths...>", "files list": "", "files install": "<repo-url>", "files sync": "", "files status": "",
  "files check-store": "<id>", "files conflicts list": "", "files conflicts show": "<conflict>", "files conflicts resolve": "<conflict>",
  "files deleted": "", "files restore": "<path>", "files rm": "<path>", "memory instructions list": "", "memory instructions add": "<id>", "memory instructions remove": "<id>", serve: "", ui: "", watch: "", uninstall: "",
};
const ARGS = new Map(Object.entries(COMMANDS));
const COMMAND_NAMES = new Set([...ARGS.keys()].map((k) => k.split(" ")[0]!));

const STOP_WORDS = new Set(["again", "then", "there", "to", "and", "on", "with", "from", "in", "once", "or", "for", "first", "here"]);
const PLACEHOLDER = /<[^<>\s]+>/;

// Runs as written: it names a whole command, the words before any option fill that command's arguments, and none is a <placeholder>.
function complete(command: string): boolean {
  if (PLACEHOLDER.test(command)) return false;
  const words = command.split(/\s+/).slice(1);
  for (let n = 1; n <= words.length; n++) {
    const usage = ARGS.get(words.slice(0, n).join(" "));
    if (usage === undefined) continue;
    const rest = words.slice(n);
    const option = rest.findIndex((w) => w.startsWith("-"));
    const given = option < 0 ? rest.length : option;
    const slots = usage.split(" ").filter(Boolean);
    const most = slots.some((s) => s.endsWith("...]") || s.endsWith("...>")) ? Infinity : slots.length;
    return given >= slots.filter((s) => s.startsWith("<")).length && given <= most;
  }
  return false;
}

// A backticked span is code exactly as written. Outside one, "enplace <command>" runs to the first word that reads as prose,
// and is copyable only if it ends at a clean boundary and names no path, since unquoted prose cannot show where a path ends.
export function prose(text: string): Span[] {
  const out: Span[] = [];
  const quoted = /`([^`\n]+)`/g;
  let at = 0;
  for (let m = quoted.exec(text); m; m = quoted.exec(text)) {
    bare(text.slice(at, m.index), out);
    const code = m[1]!.trim();
    out.push({ code, copy: /^enplace\s/.test(code) && complete(code) });
    at = quoted.lastIndex;
  }
  bare(text.slice(at), out);
  return out.filter((s) => !("text" in s) || s.text);
}

function bare(text: string, out: Span[]) {
  const re = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)|\benplace(?= )/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) {
      out.push({ text: text.slice(at, m.index) }, { time: m[1] });
      at = re.lastIndex;
      continue;
    }
    const words: string[] = [];
    const word = /\s+(\S+)/y;
    word.lastIndex = re.lastIndex;
    let end = re.lastIndex;
    let clean = true;
    for (let w = word.exec(text); w; w = word.exec(text)) {
      const core = w[1]!.replace(/[,.;:)]+$/, "");
      if (STOP_WORDS.has(core)) break;
      if (!core || core.includes("`") || /^[A-Z(]/.test(core)) { clean = false; break; }
      words.push(core);
      end = w.index + w[0].length - (w[1]!.length - core.length);
      if (core !== w[1]) break;
    }
    // "enplace leaves it off" is prose about the tool, not a command.
    if (!COMMAND_NAMES.has(words[0] ?? "")) continue;
    const code = `enplace ${words.join(" ")}`;
    const path = words.slice(1).some((w) => /[\\/~]|^[A-Za-z]:/.test(w));
    out.push({ text: text.slice(at, m.index) }, { code, copy: clean && !path && complete(code) });
    at = end;
    re.lastIndex = end;
  }
  out.push({ text: text.slice(at) });
}

// One button label per command: "Copy" alone, or the fewest leading words after enplace that tell the commands apart.
export function copyLabels(commands: string[]): string[] {
  if (commands.length === 1) return ["Copy"];
  const words = commands.map((c) => c.split(/\s+/).slice(1));
  const most = Math.max(...words.map((w) => w.length));
  for (let n = 1; n <= most; n++) {
    const labels = words.map((w) => `Copy ${w.slice(0, n).join(" ")}`);
    if (new Set(labels).size === labels.length) return labels;
  }
  return commands.map((c) => `Copy ${c}`);
}
