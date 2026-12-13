import { describe, expect, it } from "vitest";
import { localEdits, replay, shownPath } from "../src/localedit.js";

const j = (o: unknown) => `${JSON.stringify(o, null, 2)}\n`;
const base = { mcpServers: { db: { command: "db" }, lint: { command: "lint" } } };

describe("localEdits and replay, JSON", () => {
  it("carries an added server across a repo change that appends another and reindents", () => {
    const mine = localEdits(".mcp.json", j(base), j({ mcpServers: { ...base.mcpServers, mine: { command: "m" } } }));
    expect(mine).toEqual([{ path: ["mcpServers", "mine"], was: undefined, now: { command: "m" } }]);
    const repo = `${JSON.stringify({ mcpServers: { ...base.mcpServers, team: { command: "t" } } }, null, 4)}\n`;
    const r = replay(".mcp.json", repo, mine);
    expect(r.conflicts).toEqual([]);
    expect(JSON.parse(r.text).mcpServers).toEqual({ ...base.mcpServers, team: { command: "t" }, mine: { command: "m" } });
    expect(r.text).toContain('\n        "mine": {\n            "command": "m"');
  });

  it("keeps the repo's value where you and the repo changed the same one, and applies the rest", () => {
    const mine = localEdits(".mcp.json", j(base), j({ mcpServers: { db: { command: "mydb" }, lint: { command: "lint" }, x: { command: "x" } } }));
    const r = replay(".mcp.json", j({ mcpServers: { db: { command: "teamdb" }, lint: { command: "lint" } } }), mine);
    expect(r.conflicts).toEqual([{ path: ["mcpServers", "db", "command"], yours: "mydb", repo: "teamdb" }]);
    expect(JSON.parse(r.text).mcpServers).toEqual({ db: { command: "teamdb" }, lint: { command: "lint" }, x: { command: "x" } });
  });

  it("drops an edit the repo has since made itself, and leaves out paths enplace wrote", () => {
    const disk = j({ mcpServers: { ...base.mcpServers, mine: { command: "m" }, ours: { command: "o" } } });
    const mine = localEdits(".mcp.json", j(base), disk, [{ at: ["mcpServers"], entry: "ours" }]);
    expect(mine.map((e) => e.path)).toEqual([["mcpServers", "mine"]]);
    expect(replay(".mcp.json", j({ mcpServers: { ...base.mcpServers, mine: { command: "m" } } }), mine).edits).toEqual([]);
  });

  it("removes a server you removed", () => {
    const mine = localEdits(".mcp.json", j(base), j({ mcpServers: { db: base.mcpServers.db } }));
    expect(JSON.parse(replay(".mcp.json", j(base), mine).text)).toEqual({ mcpServers: { db: { command: "db" } } });
  });
});

describe("localEdits and replay, TOML", () => {
  const committed = 'model = "a"\n\n[mcp_servers.db]\ncommand = "db"\n';
  const region = "# enplace managed region begin\n[mcp_servers.ours]\ncommand = \"o\"\n# enplace managed region end\n";

  it("carries your table, comments kept, across a repo change that appends another table", () => {
    const disk = `${committed}\n# my server\n[mcp_servers.mine]\ncommand = "m"\n\n${region}`;
    const mine = localEdits(".codex/config.toml", committed, disk);
    expect(mine.map((e) => e.path)).toEqual([["mcp_servers", "mine"]]);
    const repo = `${committed}\n[mcp_servers.team]\ncommand = "t"\n`;
    const r = replay(".codex/config.toml", repo, mine);
    expect(r.conflicts).toEqual([]);
    expect(r.text).toBe(`${repo}\n[mcp_servers.mine]\ncommand = "m"\n`);
  });

  it("reports a table you and the repo both changed and keeps the repo's", () => {
    const mine = localEdits(".codex/config.toml", committed, committed.replace('"db"', '"mydb"'));
    const repo = committed.replace('"db"', '"teamdb"');
    const r = replay(".codex/config.toml", repo, mine);
    expect(r.conflicts).toEqual([{ path: ["mcp_servers", "db"], yours: { command: "mydb" }, repo: { command: "teamdb" } }]);
    expect(r.text).toBe(repo);
  });

  it("carries a root key edit", () => {
    const mine = localEdits(".codex/config.toml", committed, committed.replace('"a"', '"b"'));
    expect(replay(".codex/config.toml", `${committed}\n[x]\ny = 1\n`, mine).text).toBe(`model = "b"\n\n[mcp_servers.db]\ncommand = "db"\n\n[x]\ny = 1\n`);
  });

  it("keeps an edit to the top-of-file block while enplace owns an entry", () => {
    const mine = localEdits(".codex/config.toml", committed, `${committed.replace('"a"', '"b"')}\n${region}`, [{ at: ["mcp_servers"], entry: "ours" }]);
    expect(mine.map((e) => e.path)).toEqual([["#key", "model"]]);
  });

  it("merges top-level keys one by one, so a repo-added key is not a conflict", () => {
    const mine = localEdits(".codex/config.toml", committed, committed.replace('"a"', '"b"'));
    const repo = `approval_policy = "never"\n${committed}`;
    const r = replay(".codex/config.toml", repo, mine);
    expect(r.conflicts).toEqual([]);
    expect(r.text).toBe(repo.replace('"a"', '"b"'));
  });

  it("keeps the repo's value and reports only that key when both changed model", () => {
    const disk = committed.replace('"a"', '"b"').replace('model', 'mine = 1\nmodel');
    const mine = localEdits(".codex/config.toml", committed, disk);
    const repo = `approval_policy = "never"\n${committed.replace('"a"', '"c"')}`;
    const r = replay(".codex/config.toml", repo, mine);
    expect(r.conflicts).toEqual([{ path: ["#key", "model"], yours: "b", repo: "c" }]);
    expect(r.text).toBe(repo.replace('"c"\n', '"c"\nmine = 1\n'));
  });

  it("puts a new top-level key before the first table, and removes one you removed", () => {
    const mine = localEdits(".codex/config.toml", committed, committed.replace("model", "sandbox = 1\nmodel"));
    expect(replay(".codex/config.toml", `${committed}\n[x]\ny = 1\n`, mine).text).toBe(`model = "a"\nsandbox = 1\n\n[mcp_servers.db]\ncommand = "db"\n\n[x]\ny = 1\n`);
    const crlf = committed.replace(/\n/g, "\r\n");
    const added = localEdits(".codex/config.toml", crlf, crlf.replace("\r\n\r\n", "\r\nsandbox = 1\r\n\r\n"));
    expect(replay(".codex/config.toml", crlf, added).text).toBe(crlf.replace("\r\n\r\n", "\r\nsandbox = 1\r\n\r\n"));
    const gone = localEdits(".codex/config.toml", committed, committed.replace('model = "a"\n', ""));
    expect(replay(".codex/config.toml", committed, gone).text).toBe(committed.replace('model = "a"\n', ""));
  });

  it("round-trips a multi-line array top-level value with the comment above it", () => {
    const base = 'model = "a"\n\n# tools\nlist = [\n  "x",\n  "y",\n]\n\n[t]\nk = 1\n';
    const disk = base.replace('"y"', '"z"');
    const mine = localEdits(".codex/config.toml", base, disk);
    expect(mine).toMatchObject([{ path: ["#key", "list"], text: '# tools\nlist = [\n  "x",\n  "z",\n]\n' }]);
    const r = replay(".codex/config.toml", `${base}\n[u]\nv = 1\n`, mine);
    expect(r.conflicts).toEqual([]);
    expect(r.text).toBe(`${disk}\n[u]\nv = 1\n`);
  });

  it("keeps the top of the file as one chunk when dotted keys do not split cleanly", () => {
    const base = 'a.b = 1\na.c = 2\nmodel = "a"\n\n[t]\nk = 1\n';
    const mine = localEdits(".codex/config.toml", base, base.replace('"a"', '"b"'));
    expect(mine.map((e) => e.path)).toEqual([[]]);
    expect(replay(".codex/config.toml", `${base}\n[u]\nv = 1\n`, mine).text).toBe(`${base.replace('"a"', '"b"')}\n[u]\nv = 1\n`);
  });

  it("replays an edit read back from state, as plain JSON, without a false conflict", () => {
    const stored = JSON.parse(JSON.stringify(localEdits(".codex/config.toml", committed, `x = 1\n${committed}`)));
    const r = replay(".codex/config.toml", committed, stored);
    expect(r.conflicts).toEqual([]);
    expect(r.text).toBe(committed.replace('model = "a"\n', 'model = "a"\nx = 1\n'));
  });

  it("replays a top-level key edit read back from state, as plain JSON, without a false conflict", () => {
    const repo = 'model = "a"\nflags = { x = 1 }\n\n[t]\ny = 1\n';
    const stored = JSON.parse(JSON.stringify(localEdits(".codex/config.toml", repo, repo.replace("x = 1", "x = 2"))));
    expect(replay(".codex/config.toml", repo, stored)).toMatchObject({ conflicts: [], text: repo.replace("x = 1", "x = 2") });
  });

  it("replays a top-of-file edit that does not split onto a repo version that does, when the repo changed only a table", () => {
    const repo = 'a.b = 1\nmodel = "a"\n\n[t]\ny = 1\n';
    const mine = localEdits(".codex/config.toml", repo, repo.replace("a.b = 1\n", "a.b = 1\na.c = 2\n"));
    expect(mine.map((e) => e.path)).toEqual([[]]);
    const r = replay(".codex/config.toml", `${repo}\n[u]\nz = 1\n`, JSON.parse(JSON.stringify(mine)));
    expect(r.conflicts).toEqual([]);
    expect(r.text).toContain("a.c = 2");
  });

  it("names a top-level key in a conflict by the key alone", () => {
    expect(shownPath(["#key", "model"])).toBe("model");
    expect(shownPath(["mcp_servers", "db"])).toBe("mcp_servers.db");
  });

  it("refuses an array of tables, which it cannot split", () => {
    expect(() => localEdits(".codex/config.toml", committed, `${committed}[[a]]\nb = 1\n`)).toThrow(/array of tables/);
  });
});

describe("localEdits and replay, JSON containers shared with enplace", () => {
  it("keeps your servers in a container enplace created, apart from enplace's", () => {
    const repo = j({ other: 1 });
    const disk = j({ other: 1, mcpServers: { local: { command: "l" }, foo: { command: "f" }, local2: { command: "l2" } } });
    const mine = localEdits(".mcp.json", repo, disk, [{ at: ["mcpServers"], entry: "foo" }]);
    expect(mine.map((e) => e.path)).toEqual([["mcpServers", "local"], ["mcpServers", "local2"]]);
    expect(JSON.parse(replay(".mcp.json", repo, mine).text)).toEqual({ other: 1, mcpServers: { local: { command: "l" }, local2: { command: "l2" } } });
  });

  it("keeps a positional array whole, so a changed argument keeps its place", () => {
    const repo = j({ mcpServers: { db: { command: "db", args: ["--port", "8080", "--host", "h"] } } });
    const mine = localEdits(".mcp.json", repo, repo.replace("8080", "9090"), [{ at: ["mcpServers"], entry: "foo" }]);
    expect(mine).toEqual([{ path: ["mcpServers", "db", "args"], was: ["--port", "8080", "--host", "h"], now: ["--port", "9090", "--host", "h"] }]);
    expect(JSON.parse(replay(".mcp.json", repo, mine).text).mcpServers.db.args).toEqual(["--port", "9090", "--host", "h"]);
    const dup = j({ a: ["--a", "1", "--b", "1"] });
    expect(JSON.parse(replay("s.json", dup, localEdits("s.json", dup, j({ a: ["--a", "1", "--b", "2"] }))).text).a).toEqual(["--a", "1", "--b", "2"]);
  });

  it("goes element by element only in a list enplace writes into, so your entry and enplace's stay apart", () => {
    const repo = j({ skills: ["a", "b"] });
    const owned = [{ at: ["skills"], entry: "!pr" }];
    const mine = localEdits("settings.json", repo, j({ skills: ["a", "b", "!mine", "!pr"] }), owned);
    expect(mine).toEqual([{ path: ["skills", "[]", "!mine"], was: undefined, now: "!mine" }]);
    expect(JSON.parse(replay("settings.json", j({ skills: ["a", "b", "c"] }), mine).text).skills).toEqual(["a", "b", "c", "!mine"]);
    const gone = localEdits("s.json", repo, j({ skills: ["a", "!pr"] }), owned);
    expect(JSON.parse(replay("s.json", j({ skills: ["b", "c", "a"] }), gone).text).skills).toEqual(["c", "a"]);
  });

  it("knows a list element that is an object by its source", () => {
    const repo = j({ packages: ["npm:a"] });
    const disk = j({ packages: ["npm:a", { source: "npm:foo", autoload: false }, { source: "npm:bar" }] });
    const mine = localEdits("settings.json", repo, disk, [{ at: ["packages"], entry: "npm:foo" }]);
    expect(mine).toEqual([{ path: ["packages", "[]", "npm:bar"], was: undefined, now: { source: "npm:bar" } }]);
  });

  it("splits a new nested object of yours around enplace's entry", () => {
    const mine = localEdits("s.json", j({ x: 1 }), j({ x: 1, a: { b: { keep: 1, ours: 2 }, c: 3 } }), [{ at: ["a", "b"], entry: "ours" }]);
    expect(mine).toEqual([{ path: ["a", "b", "keep"], was: undefined, now: 1 }, { path: ["a", "c"], was: undefined, now: 3 }]);
  });
});
