import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defineItem, fmtPolicy, removeMcp, setGroup, setMcpFields, setMcpIgnore, setReach, stripExternal, writeSource } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { deny, give, only, type Target } from "../../src/policy/reach.js";
import type { SourceFields } from "../../src/policy/types.js";

const contract = readFileSync(new URL("../fixtures/enplace.toml", import.meta.url), "utf8");
const library = [
  "pr", "grill-with-docs", "code-review-checks", "to-spec", "brand-guidelines",
  "webapp-testing", "theme-factory", "bug-report",
  "frontend-design", "writing-skills", "datadog-search", "executing-plans", "newskill", "x", "cpu",
];
const parse = (text: string) => parsePolicy(text, library);

// every edit goes through here so each result is checked to re-parse cleanly
function edited(before: string, run: () => string): string {
  expect(parse(before).errors).toEqual([]);
  const after = run();
  expect(parse(after).errors).toEqual([]);
  return after;
}

function insertion(before: string, after: string): string {
  let p = 0;
  while (p < before.length && before[p] === after[p]) p++;
  let s = 0;
  while (s < before.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  expect(p + s).toBeGreaterThanOrEqual(before.length);
  return after.slice(p, after.length - s);
}

const OPS = { give, deny, only };
type Step = [keyof typeof OPS, Partial<Target>];

// Runs give, deny and only the way the commands do: compute the new reach, then write it onto the entry.
const run = (text: string, item: string, steps: Step[]) =>
  steps.reduce((acc, [verb, t]) => {
    const p = parse(acc).policy;
    return edited(acc, () => setReach(acc, item, OPS[verb](p.reach[item], { agents: t.agents ?? null, repos: t.repos ?? null }, p.groups)));
  }, text);

const API = "github.com/me/api";
const WEB = "github.com/me/web";
const INITECH = "github.com/initech/*";
const LEGACY = "github.com/initech/legacy";
const repos = (axis: string) => `[groups]\ninitech = ["${INITECH}"]\n\n[skills]\nx = { repos = ${axis} }\n`;

describe("give, deny and only edit the entry in place", () => {
  it.each<[string, string, Step[], string]>([
    ["give everywhere from no entry", "", [["give", {}]], "[skills]\nx = {}\n"],
    ["give to two agents", "", [["give", { agents: ["claude", "pi"] }]], '[skills]\nx = { agents = ["claude", "pi"] }\n'],
    ["a list stays a list when it grows", '[skills]\nx = { agents = ["claude", "pi"] }\n', [["give", { agents: ["codex"] }]], '[skills]\nx = { agents = ["claude", "pi", "codex"] }\n'],
    ["a list stays a list when it shrinks", '[skills]\nx = { agents = ["codex", "pi"] }\n', [["deny", { agents: ["pi"] }]], '[skills]\nx = { agents = ["codex"] }\n'],
    ["a deny on every agent writes except", "[skills]\nx = {}\n", [["deny", { agents: ["claude"] }]], '[skills]\nx = { agents = { except = ["claude"] } }\n'],
    ["an except shrinks when given back", '[skills]\nx = { agents = { except = ["claude", "pi"] } }\n', [["give", { agents: ["pi"] }]], '[skills]\nx = { agents = { except = ["claude"] } }\n'],
    [
      "a repo deny adds an except axis beside the agents",
      '[skills]\nx = { agents = { except = ["claude"] } }\n', [["deny", { repos: [API] }]],
      `[skills]\nx = { agents = { except = ["claude"] }, repos = { except = ["${API}"] } }\n`,
    ],
    ["only narrows to the target", "[skills]\nx = {}\n", [["only", { agents: ["claude"] }]], '[skills]\nx = { agents = ["claude"] }\n'],
    ["only intersects a list", '[skills]\nx = { agents = ["claude", "pi"] }\n', [["only", { agents: ["pi", "codex"] }]], '[skills]\nx = { agents = ["pi"] }\n'],
    ["a deny of everything leaves agents empty", '[skills]\nx = { agents = ["claude"] }\n', [["deny", {}]], "[skills]\nx = { agents = [] }\n"],
    ["give after an empty list fills it", "[skills]\nx = { agents = [] }\n", [["give", { agents: ["pi"] }]], '[skills]\nx = { agents = ["pi"] }\n'],
    ["give that is already held writes nothing", '[skills]\nx = { agents = ["pi"] }\n', [["give", { agents: ["pi"], repos: [API] }]], '[skills]\nx = { agents = ["pi"] }\n'],
    ["metadata keys stay", '[skills]\ncpu = { invocation = "manual" }\n', [], '[skills]\ncpu = { invocation = "manual" }\n'],
    ["give into an empty entry reaches only the target", "[skills]\nx = { agents = [] }\n", [["give", { agents: ["pi"], repos: [API] }]], `[skills]\nx = { agents = ["pi"], repos = ["${API}"] }\n`],
    ["deny of a glob over an except", repos(`{ except = ["${LEGACY}"] }`), [["deny", { repos: [INITECH] }]], repos(`{ except = ["${INITECH}"] }`)],
    ["deny of a group over an except", repos(`{ except = ["${LEGACY}"] }`), [["deny", { repos: ["initech"] }]], repos('{ except = ["initech"] }')],
    ["only of a glob over an except", repos(`{ except = ["${LEGACY}"] }`), [["only", { repos: [INITECH] }]], repos(`{ in = ["${INITECH}"], except = ["${LEGACY}"] }`)],
    ["only of a glob over an in list", repos('{ in = ["github.com/initech/x", "github.com/o/y"] }'), [["only", { repos: [INITECH] }]], repos('{ in = ["github.com/initech/x"] }')],
  ])("%s", (_n, before, steps, after) => {
    expect(run(before, "skill:x", steps)).toBe(after);
  });

  it("puts a new entry in key order when the table is sorted, and at the end when it is not", () => {
    expect(run("[plugins]\nw = {}\ny = {}\n", "plugin:x", [["give", {}]])).toBe("[plugins]\nw = {}\nx = {}\ny = {}\n");
    expect(run("[plugins]\ny = {}\nw = {}\n", "plugin:x", [["give", {}]])).toBe("[plugins]\ny = {}\nw = {}\nx = {}\n");
  });

  it("keeps an entry's other keys", () => {
    expect(run('[skills]\ncpu = { invocation = "manual" }\n', "skill:cpu", [["only", { agents: ["claude"] }]]))
      .toBe('[skills]\ncpu = { invocation = "manual", agents = ["claude"] }\n');
  });

  it("adds to on when one rectangle cannot hold the reach", () => {
    const text = run(`[skills]\nx = { agents = ["claude"], repos = ["user"] }\n`, "skill:x", [["give", { agents: ["pi"], repos: [API] }]]);
    expect(text).toBe(`[skills]\nx = { on = [\n  { agents = ["claude"], repos = ["user"] },\n  { agents = ["pi"], repos = ["${API}"] },\n] }\n`);
  });

  it("splits into two rectangles when a deny cuts one agent in one repo", () => {
    const text = run("[skills]\nx = {}\n", "skill:x", [["deny", { agents: ["claude"], repos: [API] }]]);
    expect(text).toBe(`[skills]\nx = { on = [\n  { agents = { except = ["claude"] } },\n  { agents = ["claude"], repos = { except = ["${API}"] } },\n] }\n`);
    const p = parse(text).policy;
    expect(give(p.reach["skill:x"], { agents: ["claude"], repos: [WEB] }, p.groups)).toEqual(p.reach["skill:x"]);
  });

  it("writes reach keys onto an MCP table and a source table, and keeps their fields", () => {
    const mcp = run(contract, "mcp:atlas", [["give", { repos: [API] }]]);
    expect(insertion(contract, mcp)).toBe(`, "${API}"`);
    const sha = "a".repeat(40);
    const src = `[sources.s]\nrepo = "https://github.com/o/r"\npin = "${sha}"\n`;
    expect(run(src, "source:s", [["deny", {}]])).toBe(`${src}agents = []\n`);
  });

  it("writes on into an MCP table one rectangle per line", () => {
    const text = run('[mcp.m]\nurl = "https://m.test/mcp"\nagents = ["claude"]\nrepos = ["user"]\n', "mcp:m", [["give", { agents: ["pi"], repos: [API] }]]);
    expect(text).toBe(`[mcp.m]\nurl = "https://m.test/mcp"\non  = [\n  { agents = ["claude"], repos = ["user"] },\n  { agents = ["pi"], repos = ["${API}"] },\n]\n`);
  });

  it("quotes a plugin key with a marketplace", () => {
    expect(setReach("", "plugin:foo@m1", give(undefined, { agents: ["claude"], repos: null }))).toBe('[plugins]\n"foo@m1" = { agents = ["claude"] }\n');
  });

  it("null removes the entry, which leaves the item unmanaged", () => {
    expect(setReach('[skills]\nx = { agents = ["pi"] }\npr = {}\n', "skill:x", null)).toBe("[skills]\npr = {}\n");
    expect(setReach('[mcp.m]\nurl = "https://m.test/mcp"\n', "mcp:m", null)).toBe("");
  });

  it("refuses reach for an MCP server with no definition", () => {
    expect(() => setReach("", "mcp:nope", give(undefined, { agents: null, repos: null }))).toThrow(/not defined/);
  });

  it("emits no bare LF when editing a CRLF file", () => {
    const text = '[skills]\r\npr = {}\r\n';
    const out = setReach(text, "skill:x", give(undefined, { agents: ["claude"], repos: [API] }));
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
  });
});

describe("setGroup", () => {
  it("adds, replaces and removes a group", () => {
    const added = setGroup("", "apps", [API]);
    expect(added).toBe(`[groups]\napps = ["${API}"]\n`);
    expect(setGroup(added, "apps", [WEB])).toBe(`[groups]\napps = ["${WEB}"]\n`);
    expect(setGroup(added, "apps", null)).toBe("[groups]\n");
  });
});

describe("fmtPolicy", () => {
  const messy = `[mcp.m]
url = "https://m.test/mcp"
agents = ["pi", "pi"]

[skills]
to-spec = {}
# keep me with pr
pr = { on = [{ agents = [] }, { agents = ["claude"] }] }

[groups]
apps = ["${API}"]
`;
  const tidy = `[groups]
apps = ["${API}"]

[skills]
# keep me with pr
pr = { on = [
  { agents = ["claude"] },
] }
to-spec = {}

[mcp.m]
url = "https://m.test/mcp"
agents = ["pi"]
`;

  it("sorts tables and entries, drops empty rectangles and duplicate members", () => {
    expect(edited(messy, () => fmtPolicy(messy))).toBe(tidy);
  });

  it("is idempotent and leaves a tidy file as it is", () => {
    expect(fmtPolicy(tidy)).toBe(tidy);
    expect(fmtPolicy(contract)).toBe(fmtPolicy(fmtPolicy(contract)));
  });

  it("keeps a comment that a blank line separates from the next entry", () => {
    const text = "[skills]\nto-spec = {}\n# about pr\n\npr = {}\n";
    expect(edited(text, () => fmtPolicy(text))).toBe("[skills]\npr = {}\nto-spec = {}\n# about pr\n");
  });

  it("keeps a native sub-table after its server", () => {
    const text = '[mcp.chrome-devtools-mcp]\nurl = "https://a.test"\n\n[mcp.chrome-devtools]\nurl = "https://b.test"\n\n[mcp.chrome-devtools.native.pi]\ndirectTools = "search"\n';
    expect(fmtPolicy(text)).toBe('[mcp.chrome-devtools]\nurl = "https://b.test"\n\n[mcp.chrome-devtools.native.pi]\ndirectTools = "search"\n\n[mcp.chrome-devtools-mcp]\nurl = "https://a.test"\n');
  });
});

describe("defineItem", () => {
  it("adds a skill entry and replaces an existing one in place", () => {
    const added = edited(contract, () => defineItem(contract, "skill:newskill", { invocation: "manual" }));
    expect(insertion(contract, added)).toBe('newskill           = { invocation = "manual" }\n');
    const changed = edited(contract, () => defineItem(contract, "skill:writing-skills", { lifecycle: "retired", since: "2027-01-01" }));
    expect(parse(changed).policy.skills["writing-skills"]).toEqual({ lifecycle: "retired", since: "2027-01-01" });
  });

  it("keeps a skill's reach keys when its settings change", () => {
    const text = '[skills]\nx = { agents = ["pi"] }\n';
    expect(defineItem(text, "skill:x", { invocation: "manual" })).toBe('[skills]\nx = { invocation = "manual", agents = ["pi"] }\n');
  });

  it("adds an mcp table after the last mcp table and rewrites one keeping comments and reach keys", () => {
    const added = edited(contract, () => defineItem(contract, "mcp:notion", { url: "https://mcp.notion.com/mcp" }));
    expect(added.replace('\n[mcp.notion]\nurl = "https://mcp.notion.com/mcp"\n', "")).toBe(contract);
    expect(added.indexOf("[mcp.notion]")).toBeGreaterThan(added.indexOf("[mcp.context7]"));
    expect(added.indexOf("[mcp.notion]")).toBeLessThan(added.indexOf("[agents.claude]"));

    const changed = edited(contract, () =>
      defineItem(contract, "mcp:datadog", { command: "node", args: ["x.js"], env: ["DATADOG_TOKEN"] }));
    expect(changed).toContain('env     = ["DATADOG_TOKEN"]            # names only');
    expect(changed).toContain('agents  = ["pi"]');
    expect(parse(changed).policy.mcp["datadog"]).toEqual({ command: "node", args: ["x.js"], env: ["DATADOG_TOKEN"] });
  });

  it("creates a missing section in position", () => {
    const bare = '[mcp.a]\nurl = "https://a.test"\n';
    const text = edited(bare, () => defineItem(bare, "skill:newskill", {}));
    expect(text.indexOf("[skills]")).toBeLessThan(text.indexOf("[mcp.a]"));
    expect(parse(text).policy.skills["newskill"]).toEqual({});
  });
});

describe("stripExternal", () => {
  const head = contract.slice(0, contract.indexOf("# 4 "));
  const extra = "[exports]\nother = { pr = \"mirror\" }\n";

  it.each([
    ["the trailing section", contract, head.replace(/\n+$/, "\n")],
    ["a block below a hand-written table", `${head}${extra}\n[external."plugin:z"]\nagents = ["pi"]\nprovides = []\n`, `${head}${extra}`],
  ])("removes %s and is idempotent", (_n, before, after) => {
    const once = stripExternal(before);
    expect(once).toBe(after);
    expect(stripExternal(once)).toBe(once);
  });

  it("returns a policy without the section unchanged", () => {
    expect(stripExternal(head)).toBe(head);
  });
});

describe("writeSource", () => {
  const sha = (c: string) => c.repeat(40);
  const def: SourceFields = {
    repo: "https://github.com/obra/superpowers", ref: "main", follow: false, pin: sha("a"), skillsPath: "skills",
    modes: { claude: "native", codex: "flat" }, native: { claude: "superpowers@claude-plugins-official" }, adopt: false, exclude: [],
  };
  const blockOf = (text: string) => /\[sources\.matt\][^[]*/.exec(text)?.[0] ?? "";
  const outside = (text: string) => text.replace(/\[sources\.matt\][^[]*/, "");
  const added = edited(contract, () => writeSource(contract, "matt", def));

  it.each([
    ["adds a source", () => added, { matt: { ...def, skills: null } }],
    ["changes only the pin", () => writeSource(added, "matt", { ...def, pin: sha("b") }), { matt: { ...def, pin: sha("b"), skills: null } }],
    ["adopt and pick round trip", () => writeSource(added, "matt", { ...def, adopt: true, pick: ["grilling"] }), { matt: { ...def, adopt: true, pick: ["grilling"], skills: ["grilling"] } }],
    ["follow round trips", () => writeSource(added, "matt", { ...def, follow: true }), { matt: { ...def, follow: true, skills: null } }],
    ["removes a source", () => writeSource(added, "matt", null), {}],
  ])("%s", (_n, run, expected) => {
    expect(parse(edited(contract, run)).policy.sources).toEqual(expected);
  });

  it("leaves every byte outside the block unchanged on add and remove", () => {
    expect(outside(added).replace(/\n+/g, "\n")).toBe(contract.replace(/\n+/g, "\n"));
    expect(writeSource(added, "matt", null)).toBe(contract);
    const pinned = writeSource(added, "matt", { ...def, pin: sha("b") });
    expect(outside(pinned)).toBe(outside(added));
    expect(blockOf(pinned)).toContain(sha("b"));
  });

  it("keeps a source's reach keys when its fields change", () => {
    const flat = { ...def, modes: { codex: "flat" as const } };
    const text = `${writeSource("", "matt", flat)}agents = ["codex"]\n`;
    expect(writeSource(text, "matt", { ...flat, exclude: ["x"] })).toContain('agents = ["codex"]');
  });

  it("places [sources] after [mcp] and before [agents]", () => {
    expect(added.indexOf("[sources.matt]")).toBeGreaterThan(added.indexOf("[mcp.context7]"));
    expect(added.indexOf("[sources.matt]")).toBeLessThan(added.indexOf("[agents.claude]"));
  });
});

describe("setMcpIgnore", () => {
  const head = '[agents.codex.mcp]\nformat = "codex-toml"\n';
  it.each([
    ["adds a table", "", ["node_repl"], true, '[agents.codex.mcp]\nignore = ["node_repl"]\n'],
    ["extends a list beside other keys", `${head}ignore = ["a"]\n`, ["a", "b"], true, `${head}ignore = ["a", "b"]\n`],
    ["drops the key and an emptied table", '[agents.codex.mcp]\nignore = ["a"]\n', [], true, ""],
    ["keeps an emptied table when asked", '[agents.codex.mcp]\nignore = ["a"]\n', [], false, "[agents.codex.mcp]\n"],
    ["keeps other keys when the list empties", `${head}ignore = ["a"]\n`, [], true, head],
  ])("%s", (_n, text, names, dropEmpty, expected) => {
    expect(setMcpIgnore(text, "codex", names, dropEmpty)).toBe(expected);
    expect(parsePolicy(expected, []).errors).toEqual([]);
  });

  it("refuses an inline mcp table it cannot edit in place", () => {
    expect(() => setMcpIgnore('[agents.codex]\nmcp = { file = "x" }\n', "codex", ["a"], true)).toThrow(/inline/);
  });
});

describe("removeMcp", () => {
  it("removes the server table and its native sub-tables and leaves the others", () => {
    const keep = '[mcp.other]\ncommand = "o"\n';
    const text = `${keep}\n[mcp.cu]\ncommand = "cu"\n\n[mcp.cu.native.codex]\nstartup_timeout_sec = 5\n`;
    expect(removeMcp(text, "cu")).toBe(keep);
  });
});

describe("a server whose name contains a dot", () => {
  const dotted = '[mcp."foo.bar"]\ncommand = "bar"\n\n[mcp."foo.bar".native.codex]\nstartup_timeout_sec = 5\n';
  const text = `[mcp.foo]\ncommand = "foo"\n\n${dotted}`;
  const names = (t: string) => Object.keys(parse(t).policy.mcp).sort();

  it("keeps it when the shorter-named server is removed", () => {
    expect(names(edited(text, () => removeMcp(text, "foo")))).toEqual(["foo.bar"]);
  });

  it("keeps it when the shorter-named server is redefined", () => {
    const after = edited(text, () => defineItem(text, "mcp:foo", { command: "foo2" }));
    expect(names(after)).toEqual(["foo", "foo.bar"]);
    expect(after).toContain(dotted);
  });

  it("keeps it when the shorter-named server gets an oauth value", () => {
    const withTable = `[mcp.foo]\nurl = "https://foo.example/mcp"\n\n[mcp."foo.oauth"]\ncommand = "o"\n`;
    const after = edited(withTable, () => setMcpFields(withTable, "foo", { oauth: { client_id: "id" } }));
    expect(names(after)).toEqual(["foo", "foo.oauth"]);
  });
});
