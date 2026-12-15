import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDevice } from "../../src/device.js";
import { CLAUDE_SPEC } from "../../src/memory/claude.js";
import { parseMemoryConfig } from "../../src/memory/config.js";
import { FILES, PROJECT_INSTRUCTIONS, USER_INSTRUCTIONS } from "../../src/memory/files.js";
import { expandPath } from "../../src/memory/spec.js";
import { tempDir } from "../helpers/git.js";

const SPEC_EXAMPLE = String.raw`central = "device:workstation"            # or "remote:git@github.com:you/agent-memory.git"
mirror  = "git@github.com:you/agent-memory.git"

[devices.pro]

[devices.workstation]
ssh       = "workstation"                  # host as reachable from other devices
bare_repo = "~/agent-memory.git"

# [stores.claude] is built in and on; a table here only overrides fields.

[stores.pi]                             # this user's custom pi memory extension
root       = "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory"
folders    = "*"
project    = { strategy = "jsonl-field", files = "{root}/../sessions/{name}/*.jsonl", field = "cwd", line = "first" }
folder_for = { template = "{root}/{slug}", slug = { replace = [["^[/\\\\]", ""], ["[/\\\\:]", "-"]], prefix = "--", suffix = "--" } }
index      = "MEMORY.md"
exclude    = [".consolidate-lock", "dreams.jsonl"]

[exclude]
paths = ["~/.t3/scratch/**", "/tmp/**", "/private/tmp/**", "/var/folders/**", "/private/var/folders/**", "%TEMP%/**"]
folders = ["~/.claude/projects/-private-tmp-*/memory"]

[resolver]
command   = ["pi", "-p", "--no-session", "--no-tools", "--no-extensions", "--provider", "openrouter", "--model", "deepseek/deepseek-v4.1-flash"]   # provider pending the user's choice
timeout_s = 90

[timing]
push_debounce_ms = 2000
poll_seconds     = { hub = 5, remote = 15 }
`;

describe("memory.toml", () => {
  it("parses the spec's example config", () => {
    const c = parseMemoryConfig(SPEC_EXAMPLE);
    expect(c.central).toEqual({ kind: "device", device: "workstation" });
    expect(c.mirror).toBe("git@github.com:you/agent-memory.git");
    expect(c.devices.workstation).toEqual({ ssh: "workstation", bareRepo: "~/agent-memory.git" });
    expect(c.devices.pro).toEqual({});
    expect(c.storeErrors).toEqual([]);
    expect(c.stores.map((s) => s.id)).toEqual(["claude", "pi", "user-instructions", "project-instructions", "files"]);
    expect(c.stores[1]).toEqual({
      kind: "folders",
      id: "pi",
      root: "{env:PI_CODING_AGENT_DIR|~/.pi/agent}/memory",
      folders: "*",
      project: { strategy: "jsonl-field", files: "{root}/../sessions/{name}/*.jsonl", field: "cwd", line: "first" },
      folderFor: {
        template: "{root}/{slug}",
        slug: { replace: [["^[/\\\\]", ""], ["[/\\\\:]", "-"]], prefix: "--", suffix: "--" },
      },
      index: "MEMORY.md",
      exclude: [".consolidate-lock", "dreams.jsonl"],
      enabled: false,
      conflicts: "resolver",
    });
    expect(c.excludePaths).toEqual(["~/.t3/scratch/**", "/tmp/**", "/private/tmp/**", "/var/folders/**", "/private/var/folders/**", "%TEMP%/**"]);
    expect(c.excludeFolders).toEqual(["~/.claude/projects/-private-tmp-*/memory"]);
    expect(c.resolver?.command.slice(0, 2)).toEqual(["pi", "-p"]);
    expect(c.resolver?.timeoutS).toBe(90);
    expect(c.timing).toEqual({ pushDebounceMs: 2000, pollSeconds: { hub: 5, remote: 15 } });
  });

  it("fills defaults and accepts a remote central", () => {
    const c = parseMemoryConfig('central = "remote:git@host:m.git"');
    expect(c.central).toEqual({ kind: "remote", url: "git@host:m.git" });
    expect(c.excludeFolders).toEqual([]);
    expect(c.timing).toEqual({ pushDebounceMs: 2000, pollSeconds: { hub: 5, remote: 15 } });
    expect(c.resolver).toBeUndefined();
  });

  it.each([
    ['["~/work/**"]', ["~/.t3/scratch/**", "/tmp/**", "/private/tmp/**", "/var/folders/**", "/private/var/folders/**", "%TEMP%/**", "~/work/**"]],
    ['["~/work/**", "!/tmp/**"]', ["~/.t3/scratch/**", "/private/tmp/**", "/var/folders/**", "/private/var/folders/**", "%TEMP%/**", "~/work/**"]],
  ])("[exclude].paths %s adds to the defaults, and ! drops one", (paths, want) => {
    expect(parseMemoryConfig(`central = "remote:x"\n[exclude]\npaths = ${paths}`).excludePaths).toEqual(want);
  });

  it.each(["", 'central = "workstation"', "central = 3"])("throws when central is missing or malformed (%j)", (text) => {
    expect(() => parseMemoryConfig(text)).toThrow(/central/);
  });

  it("claude is built in and a table only overrides fields", () => {
    const base = 'central = "device:a"\n';
    expect(parseMemoryConfig(base).stores).toEqual([CLAUDE_SPEC, USER_INSTRUCTIONS, PROJECT_INSTRUCTIONS, FILES]);
    expect(parseMemoryConfig(base + "[stores.claude]\nenabled = false").stores[0]).toEqual({ ...CLAUDE_SPEC, enabled: false });
    expect(parseMemoryConfig(base + '[stores.claude]\nroot = "/x"').stores[0]).toEqual({ ...CLAUDE_SPEC, root: "/x" });
  });

  it.each([
    ["is off with no enabled field", "", false],
    ["is on with enabled = true", "\nenabled = true", true],
  ])("a custom store %s", (_name, line, enabled) => {
    const pi = SPEC_EXAMPLE.replace("[stores.pi]", `[stores.pi]${line}`);
    expect(parseMemoryConfig(pi).stores.find((s) => s.id === "pi")?.enabled).toBe(enabled);
  });

  it("a bad store table is reported, not fatal", () => {
    const text = SPEC_EXAMPLE.replace(/^project .*\n/m, "");
    const c = parseMemoryConfig(text);
    expect(c.storeErrors).toEqual([{ id: "pi", error: expect.stringContaining("project") }]);
    expect(c.stores.map((s) => s.id)).toEqual(["claude", "user-instructions", "project-instructions", "files"]);
  });

  it.each([
    ["enabled = false", { stores: [{ ...PROJECT_INSTRUCTIONS, enabled: false }], storeErrors: [] }],
    ['root = "/x"', { stores: [], storeErrors: [{ id: "project-instructions", error: expect.stringContaining("only enabled") }] }],
  ])("an instruction store table takes only enabled: %s", (line, want) => {
    const c = parseMemoryConfig(`central = "device:a"\n[stores.project-instructions]\n${line}\n`);
    expect({ stores: c.stores.filter((s) => s.id === "project-instructions"), storeErrors: c.storeErrors }).toEqual(want);
  });

  it.each([
    ['paths = { "~" = [".pi/agent/my-memory/"], "github.com/o/r" = ["notes\\\\todo.md"] }', {
      stores: [{ ...FILES, placement: { from: "paths", paths: { "~": [".pi/agent/my-memory"], "github.com/o/r": ["notes/todo.md"] } } }], storeErrors: [],
    }],
    ['paths = [".claude/plans"]', { stores: [], storeErrors: [{ id: "files", error: expect.stringContaining("project key") }] }],
    ['paths = { "a/~/b" = ["x"] }', { stores: [], storeErrors: [{ id: "files", error: expect.stringContaining("invalid key") }] }],
    ['paths = { "~" = [".claude/*.md"] }', { stores: [], storeErrors: [{ id: "files", error: expect.stringContaining("glob") }] }],
    ['paths = { "github.com/o/r" = [".git/config"] }', { stores: [], storeErrors: [{ id: "files", error: expect.stringContaining("not a valid") }] }],
    ['paths = { "~" = ["../outside"] }', { stores: [], storeErrors: [{ id: "files", error: expect.stringContaining("not a valid") }] }],
    ['root = "/x"', { stores: [], storeErrors: [{ id: "files", error: expect.stringContaining("enabled and paths") }] }],
  ])("the files store takes paths under home or per project: %s", (line, want) => {
    const c = parseMemoryConfig(`central = "device:a"\n[files]\n${line}\n`);
    expect({ stores: c.stores.filter((s) => s.id === "files"), storeErrors: c.storeErrors }).toEqual(want);
  });

  it("refuses a guard setting, since the credential guard runs for every store", () => {
    for (const v of ["true", "false"]) {
      expect(parseMemoryConfig(`central = "device:a"\n[stores.claude]\nguard = ${v}\n`).storeErrors).toEqual([{ id: "claude", error: expect.stringContaining("cannot be turned off") }]);
    }
  });

  it.each([".docker", ".kube/config", ".config/gh", ".ssh/known_hosts", ".AWS"])("refuses the synced path %s, which is or sits in a credential folder", (path) => {
    const c = parseMemoryConfig(`central = "device:a"\n[files.paths]\n"~" = [${JSON.stringify(path)}]\n`);
    expect(c.storeErrors).toEqual([{ id: "files", error: expect.stringContaining("a folder that holds credentials") }]);
  });

  it("refuses the files store under [stores], where versions that predate it would read it as a broken memory store", () => {
    const c = parseMemoryConfig(`central = "device:a"\n[stores.files.paths]\n"~" = ["notes"]\n`);
    expect(c.storeErrors).toEqual([{ id: "files", error: expect.stringContaining("top-level [files]") }]);
  });

  it.each([
    ["an unknown match", 'match = "file"'],
    ["a bad line", 'line = "last"'],
  ])("rejects %s on a jsonl-field project", (_, extra) => {
    const text = `central = "device:a"\n[stores.x]\nroot = "/r"\nfolders = "*"\nfolder_for = { template = "{root}/{slug}", slug = { replace = [] } }\n` +
      `project = { strategy = "jsonl-field", files = "f", field = "cwd", ${extra} }\n`;
    expect(parseMemoryConfig(text).storeErrors[0]?.error).toMatch(/project/);
  });

  it("parses custom [instructions.<id>] entries and reports bad ones without failing the config", () => {
    const text = `central = "device:a"
[instructions.gemini-cli]
user = { dir = "{env:GEMINI_HOME|~/.gemini}", files = ["GEMINI.md"] }
project = ["GEMINI.md", ".gemini\\\\local.md"]

[instructions.cursor]
project = [".cursorrules"]

[instructions.antigravity]
enabled = false

[instructions.bad-path]
project = ["../escape.md"]

[instructions.empty]
`;
    const c = parseMemoryConfig(text);
    expect(c.instructions).toEqual({
      "gemini-cli": { user: { dir: "{env:GEMINI_HOME|~/.gemini}", files: ["GEMINI.md"] }, project: ["GEMINI.md", ".gemini/local.md"], enabled: true },
      cursor: { project: [".cursorrules"], enabled: true },
      antigravity: { enabled: false },
    });
    expect(c.storeErrors).toEqual([
      { id: "instructions.bad-path", error: expect.stringContaining("relative file path") },
      { id: "instructions.empty", error: expect.stringContaining("user, project") },
    ]);
  });
});

describe("expandPath", () => {
  it.each([
    ["env set", "{env:CLAUDE_CONFIG_DIR|~/.claude}/projects", { HOME: "/h", CLAUDE_CONFIG_DIR: "/cfg" }, "/cfg/projects"],
    ["env unset", "{env:CLAUDE_CONFIG_DIR|~/.claude}/projects", { HOME: "/h" }, "/h/.claude/projects"],
    ["tilde", "~/code", { HOME: "/h" }, "/h/code"],
    ["{home}", "{home}/code", { HOME: "/h" }, "/h/code"],
    ["vars", "{root}/{slug}/memory", { HOME: "/h" }, "/r/s/memory"],
    ["windows home with a space", "~/.claude/projects", { USERPROFILE: "C:\\Users\\Tyler Ho" }, "C:\\Users\\Tyler Ho/.claude/projects"],
  ])("%s", (_, template, env, expected) => {
    expect(expandPath(template, { root: "/r", slug: "s" }, env)).toBe(expected);
  });
});

describe("device.toml memory_repo", () => {
  let home: string;
  let saved: [string | undefined, string | undefined];
  beforeEach(() => {
    saved = [process.env.HOME, process.env.USERPROFILE];
    home = tempDir();
    process.env.HOME = process.env.USERPROFILE = home;
    mkdirSync(join(home, ".config/enplace"), { recursive: true });
  });
  afterEach(() => {
    for (const [k, v] of [["HOME", saved[0]], ["USERPROFILE", saved[1]]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("is optional and expands ~", () => {
    const file = join(home, ".config/enplace/device.toml");
    writeFileSync(file, 'device = "mac"\nrepo = "~/skills"\n');
    expect(loadDevice().memoryRepo).toBeUndefined();
    writeFileSync(file, 'device = "mac"\nrepo = "~/skills"\nmemory_repo = "~/agent-memory"\n');
    expect(loadDevice().memoryRepo).toBe(join(home, "agent-memory"));
  });
});

describe("mirror_fallback", () => {
  const on = (text: string) => `mirror_fallback = true\n${text}`;

  it("is absent unless mirror_fallback = true", () => {
    expect(parseMemoryConfig(SPEC_EXAMPLE).mirrorFallback).toBeUndefined();
    expect(parseMemoryConfig(`mirror_fallback = false\n${SPEC_EXAMPLE}`).mirrorFallback).toBeUndefined();
  });

  it.each([
    ["no timing value", on(SPEC_EXAMPLE), 60],
    ["mirror_poll_seconds = 120", on(`${SPEC_EXAMPLE}mirror_poll_seconds = 120\n`), 120],
    ["mirror_poll_seconds = 0", on(`${SPEC_EXAMPLE}mirror_poll_seconds = 0\n`), 60],
  ])("parses %s", (_name, text, pollSeconds) => {
    expect(parseMemoryConfig(text).mirrorFallback).toEqual({ pollSeconds });
  });

  it.each([
    ["a remote central", on(SPEC_EXAMPLE.replace(/^central = .*$/m, 'central = "remote:git@github.com:o/m.git"')), 'memory.toml: mirror_fallback needs central = "device:<name>"'],
    ["no mirror", on(SPEC_EXAMPLE.replace(/^mirror .*\n/m, "")), "memory.toml: mirror_fallback needs a mirror URL"],
    ["a non-boolean value", `mirror_fallback = "yes"\n${SPEC_EXAMPLE}`, "memory.toml: mirror_fallback must be true or false"],
    ["a mirror with a token", on(SPEC_EXAMPLE.replace(/^mirror .*$/m, 'mirror = "https://tok@github.com/o/m.git"')), "memory.toml: mirror must not carry a username or token when mirror_fallback is on"],
  ])("refuses %s", (_name, text, message) => {
    expect(() => parseMemoryConfig(text)).toThrow(message);
  });
});
