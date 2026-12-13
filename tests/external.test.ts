import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { checkoutAt, type Device } from "../src/device.js";
import { checkControl, discoverExternal, discoverInventory, parseConnectors, type Ask, type ExternalOptions } from "../src/external.js";
import { parseInventory, writeInventory, type DeviceInventory, type PluginEntry } from "../src/inventory.js";
import { parsePolicy } from "../src/policy/parse.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

let root: string;
let device: Device;
let opts: ExternalOptions;
let repoPath: string;
const claudeList = `Checking MCP server health…

claude.ai Gmail: https://gmail.example/mcp - ✔ Connected
plugin:Notion:notion: https://mcp.notion.com/mcp (HTTP) - ✔ Connected
claude.ai Google Calendar: https://cal.example/mcp - ! Needs authentication
`;

beforeEach(() => {
  root = tempDir();
  const plugin = join(root, "cache/org-skills");
  put(join(plugin, "skills/query-db/SKILL.md"), "x");
  put(join(plugin, "skills/executing-plans/SKILL.md"), "x");
  put(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { pg: { command: "pg" } } }));
  const mine = join(root, "cache/ember");
  put(join(mine, "skills/recall/SKILL.md"), "x");
  put(join(root, "installed.json"), JSON.stringify({
    version: 2,
    plugins: {
      "org-skills@acme": [{ scope: "user", installPath: plugin }],
      "ember@th-local": [{ scope: "user", installPath: mine }],
    },
  }));
  put(join(root, "managed.json"), JSON.stringify({ enabledPlugins: { "org-skills@acme": true } }));
  const codex = join(root, "codex-home");
  put(join(codex, "plugins/cache/claude-plugins-official/superpowers/7.0.0/skills/brainstorming/SKILL.md"), "x");
  put(join(codex, "plugins/cache/acme/org-skills/1.0.0/skills/query-db/SKILL.md"), "x");
  put(join(codex, "plugins/cache/x/off/1.0.0/skills/quiet/SKILL.md"), "x");
  put(join(codex, "config.toml"), [
    '[plugins."superpowers@claude-plugins-official"]', "enabled = true",
    '[plugins."org-skills@acme"]', "enabled = true",
    '[plugins."off@x"]', "enabled = false",
  ].join("\n"));
  const repo = initRepo({ origin: "git@github.com:acme/app.git" });
  put(join(repo, ".claude/skills/pr/SKILL.md"), "x");
  put(join(repo, ".claude/skills/lint/SKILL.md"), "x");
  put(join(repo, ".claude/skills/untracked/SKILL.md"), "x");
  put(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db" } } }));
  git(repo, "add", ".claude/skills/pr", ".claude/skills/lint", ".mcp.json");
  git(repo, "commit", "-q", "-m", "team files");
  device = { device: "t", repo: join(root, "policy"), searchRoots: [join(repo, "..")], linkKind: "symlink" };
  opts = {
    env: { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: join(root, "claude") },
    sourceAliases: { superpowers: ["superpowers"] },
    pluginsFile: join(root, "installed.json"),
    managedSettingsFile: join(root, "managed.json"),
    run: async () => ({ status: 0, stdout: claudeList, stderr: "" }),
  };
  repoPath = repo;
});

const discover = async () => {
  return discoverExternal(device, { ...opts, checkouts: [await checkoutAt(repoPath)] });
};

describe("discoverExternal", () => {
  it("marks a managed plugin control none and lists what it provides", async () => {
    const e = (await discover())["plugin:org-skills"]!;
    expect(e).toMatchObject({ agents: ["claude", "codex"], scope: "everywhere", control: "none" });
    expect(e.owner).toMatch(/managed settings/);
    expect(e.provides).toEqual(["mcp:pg", "skill:org-skills:executing-plans", "skill:org-skills:query-db"]);
  });

  it("records an unmanaged plugin with the user as owner", async () => {
    expect((await discover())["plugin:ember"]).toMatchObject({ scope: "user", control: "none", owner: "user, installed plugin" });
  });

  it("does not let a disabled Claude project plugin block a Pi-only source", async () => {
    const id = "anthropic-skills@local";
    put(opts.pluginsFile!, JSON.stringify({ plugins: {
      [id]: [{ scope: "project", projectPath: repoPath, installPath: join(root, "cache/datadog") }],
    } }));
    opts.sourceAliases = { "anthropic-skills": ["anthropic-skills"] };
    put(join(repoPath, ".claude/settings.json"), JSON.stringify({ enabledPlugins: { [id]: true } }));
    const ask: Ask = { verb: "only", items: ["source:anthropic-skills"] };
    expect(checkControl(ask, await discover())?.reason_code).toBe("external_read_only");

    put(join(repoPath, ".claude/settings.local.json"), JSON.stringify({ enabledPlugins: { [id]: false } }));
    expect(checkControl(ask, await discover())).toBeNull();
  });

  it("records enabled Codex plugins with what their cached install provides", async () => {
    const all = await discover();
    expect(all["plugin:superpowers"]).toEqual({
      owner: "user, installed plugin", agents: ["codex"], scope: "user", control: "none",
      provides: ["skill:superpowers:brainstorming", "source:superpowers"],
    });
    expect(all["plugin:off"]).toBeUndefined();
  });

  it("lists claude.ai connectors and ignores other lines", async () => {
    const all = await discover();
    expect(Object.keys(all).filter((k) => k.startsWith("connector:"))).toEqual(["connector:Gmail", "connector:Google Calendar"]);
    expect(all["connector:Gmail"]!.control).toBe('off for all (connectors = "off")');
  });

  it("records tracked skill folders and .mcp.json servers by repo identity", async () => {
    const all = await discover();
    expect(all["repo-skills:github.com/acme/app"]).toMatchObject({
      scope: "repo:github.com/acme/app",
      provides: ["skill:lint", "skill:pr"],
      control: "per agent and repo: your copy, the repo's copy, or off",
    });
    expect(all["repo-mcp:github.com/acme/app"]).toMatchObject({ agents: ["claude"], provides: ["mcp:db"], control: "per agent and repo: on or off" });
  });

  it("keeps a repo skill the scan no longer finds while the policy has an entry for it, so the entry still parses", async () => {
    const id = "repo-skills:github.com/acme/app";
    const previous = { [id]: { owner: "repo team", agents: ["claude"], scope: "repo:github.com/acme/app", provides: ["skill:executing-plans", "skill:pr"], control: "x" } };
    const checkouts = [await checkoutAt(repoPath)];
    const kept: string[] = [];
    const all = await discoverExternal(device, { ...opts, checkouts, previous, policySkills: ["executing-plans"], onKept: (n) => kept.push(n) });
    expect(all[id]!.provides).toEqual(["skill:executing-plans", "skill:lint", "skill:pr"]);
    expect(kept).toEqual(["executing-plans"]);
    const shipped = all[id]!.provides.map((i) => i.slice("skill:".length));
    expect(parsePolicy("[skills]\nexecuting-plans = {}\n", [], {}, undefined, shipped).errors).toEqual([]);
    const dropped = await discoverExternal(device, { ...opts, checkouts, previous });
    expect(dropped[id]!.provides).toEqual(["skill:lint", "skill:pr"]);
  });

  it("does not report a repo skill gone for a checkout this scan did not cover", async () => {
    const id = "repo-skills:github.com/acme/other";
    const previous = { [id]: { owner: "repo team", agents: ["claude"], scope: "repo:github.com/acme/other", provides: ["skill:executing-plans"], control: "x" } };
    const kept: string[] = [];
    const all = await discoverExternal(device, { ...opts, checkouts: [await checkoutAt(repoPath)], previous, policySkills: ["executing-plans"], onKept: (n) => kept.push(n) });
    expect(kept).toEqual([]);
    expect(all[id]!.provides).toEqual(["skill:executing-plans"]);
  });

  it("does not report a repo skill gone while another scanned repo still ships it", async () => {
    const other = initRepo({ origin: "git@github.com:acme/other.git" });
    put(join(other, ".claude/skills/executing-plans/SKILL.md"), "x");
    git(other, "add", ".claude/skills/executing-plans");
    git(other, "commit", "-q", "-m", "team files");
    const previous = { "repo-skills:github.com/acme/app": { owner: "repo team", agents: ["claude"], scope: "repo:github.com/acme/app", provides: ["skill:executing-plans"], control: "x" } };
    const kept: string[] = [];
    const all = await discoverExternal(device, { ...opts, checkouts: [await checkoutAt(repoPath), await checkoutAt(other)], previous, policySkills: ["executing-plans"], onKept: (n) => kept.push(n) });
    expect(kept).toEqual([]);
    expect(all["repo-skills:github.com/acme/app"]!.provides).toEqual(["skill:lint", "skill:pr"]);
  });

  describe("repo skills behind .claude/skills", () => {
    const skillsOf = async (setup: (repo: string) => void) => {
      const repo = initRepo({ origin: "git@github.com:acme/linked.git" });
      setup(repo);
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "skills");
      const all = await discoverExternal(device, { ...opts, checkouts: [await checkoutAt(repo)] });
      return all["repo-skills:github.com/acme/linked"]!;
    };

    it("lists claude when .claude/skills is a tracked symlink to the folder that holds them", async () => {
      const e = await skillsOf((repo) => {
        put(join(repo, ".agents/skills/team/SKILL.md"), "x");
        mkdirSync(join(repo, ".claude"));
        symlinkSync("../.agents/skills", join(repo, ".claude/skills"));
      });
      expect(e.provides).toEqual(["skill:team"]);
      expect(e.agents).toEqual(["antigravity", "claude", "codex", "pi"]);
    });

    it("does not list claude for a separate real .claude/skills that holds no committed skill", async () => {
      const e = await skillsOf((repo) => {
        put(join(repo, ".agents/skills/team/SKILL.md"), "x");
        put(join(repo, ".claude/skills/scratch/note.txt"), "x");
      });
      expect(e.agents).toEqual(["antigravity", "codex", "pi"]);
    });
  });

  it.each([
    ["ENOENT", () => Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" }))],
    ["timeout", () => Promise.reject(Object.assign(new Error("timed out"), { killed: true }))],
    ["EACCES", () => Promise.reject(Object.assign(new Error("x"), { code: "EACCES" }))],
    ["non-zero exit", () => Promise.resolve({ status: 1, stdout: "", stderr: "boom" })],
  ])("claude failure (%s) never throws and adds no connectors", async (_n, run) => {
    const all = await discoverExternal(device, { ...opts, run, checkouts: [] });
    expect(Object.keys(all).some((k) => k.startsWith("connector:"))).toBe(false);
    expect(all["plugin:org-skills"]).toBeDefined();
  });

  it("keeps previous connector entries when the query fails, and replaces them when it works", async () => {
    const previous = { "connector:Old": { owner: "claude.ai account", agents: ["claude"], scope: "everywhere", provides: ["mcp:claude.ai Old"], control: "x" } };
    const fail = () => Promise.reject(new Error("timeout"));
    expect((await discoverExternal(device, { ...opts, run: fail, checkouts: [], previous }))["connector:Old"]).toEqual(previous["connector:Old"]);
    const ok = await discoverExternal(device, { ...opts, checkouts: [], previous });
    expect(ok["connector:Old"]).toBeUndefined();
    expect(ok["connector:Gmail"]).toBeDefined();
  });

  it("reads a .mcp.json marked both skip-worktree and assume-unchanged as committed", async () => {
    git(repoPath, "update-index", "--skip-worktree", ".mcp.json");
    git(repoPath, "update-index", "--assume-unchanged", ".mcp.json");
    put(join(repoPath, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db" }, mine: { command: "m" } } }));
    expect((await discover())["repo-mcp:github.com/acme/app"]?.provides).toEqual(["mcp:db"]);
  });

  it("splits a skip-worktree .mcp.json into the servers the repo commits and the ones your local edit adds or changes", async () => {
    git(repoPath, "update-index", "--skip-worktree", ".mcp.json");
    put(join(repoPath, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db", args: ["--local"] }, mine: { command: "m" } } }));
    const all = await discover();
    expect(all["repo-mcp:github.com/acme/app"]?.provides).toEqual(["mcp:db"]);
    expect(all["local-mcp:github.com/acme/app"]).toMatchObject({ owner: expect.stringMatching(/^you,/), agents: ["claude"], provides: ["mcp:db", "mcp:mine"] });
  });

  it("does not count a server enplace wrote into a skip-worktree .mcp.json as your edit", async () => {
    git(repoPath, "update-index", "--skip-worktree", ".mcp.json");
    put(join(repoPath, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db" }, ours: { command: "o" } } }));
    const all = await discoverExternal(device, { ...opts, checkouts: [await checkoutAt(repoPath)], ownedItems: () => ["mcp:ours"] });
    expect(all["local-mcp:github.com/acme/app"]).toBeUndefined();
  });

  it("ignores a repo .mcp.json without mcpServers", async () => {
    put(join(repoPath, ".mcp.json"), JSON.stringify({ version: 1 }));
    expect((await discover())["repo-mcp:github.com/acme/app"]).toBeUndefined();
  });
});

describe("discoverInventory", () => {
  const skill = (dir: string, name: string) => put(join(dir, "skills", name, "SKILL.md"), "x");
  const entry = (p: Partial<PluginEntry> & Pick<PluginEntry, "agent" | "id" | "name">): PluginEntry => ({
    marketplace: null, scope: "user", projects: [], enabled: true, installPath: null, skills: [], mcp: [], ...p,
  });
  const fixtures: Record<PluginEntry["agent"], () => PluginEntry[]> = {
    claude: () => {
      const initech = join(root, "claude/plugins/cache/synced/corp-skills/1.0.0");
      skill(initech, "executing-plans");
      put(join(initech, ".mcp.json"), JSON.stringify({ pg: { command: "pg" } }));
      put(join(initech, ".claude-plugin/plugin.json"), JSON.stringify({ mcpServers: { lint: { command: "lint" } } }));
      const notion = join(root, "claude/plugins/cache/official/notion/0.1.0");
      put(join(root, "claude/plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: {
        "corp-skills@synced": [{ scope: "user", installPath: initech }, { scope: "local", projectPath: "/w/app", installPath: initech }],
        "notion@official": [{ scope: "project", projectPath: "/w/site", installPath: notion }],
      } }));
      put(join(root, "claude/settings.json"), JSON.stringify({ enabledPlugins: { "corp-skills@synced": true, "notion@official": false } }));
      return [
        entry({ agent: "claude", id: "corp-skills@synced", name: "corp-skills", marketplace: "synced", projects: ["/w/app"], installPath: initech, skills: ["executing-plans"], mcp: ["lint", "pg"] }),
        entry({ agent: "claude", id: "notion@official", name: "notion", marketplace: "official", scope: "project", projects: ["/w/site"], enabled: false, installPath: notion }),
      ];
    },
    codex: () => {
      const gh = join(root, "codex/plugins/cache/openai-curated/github/1.2.0");
      skill(gh, "review");
      put(join(gh, ".codex-plugin/plugin.json"), JSON.stringify({ mcpServers: { gh: { command: "gh" } } }));
      put(join(root, "codex/plugins/cache/openai-curated/github/1.1.0/x"), "");
      put(join(root, "codex/config.toml"), '[plugins."github@openai-curated"]\nenabled = true\n\n[plugins."ember@th-local"]\nenabled = false\n\n[plugins."docs@openai-bundled"]\n');
      return [
        entry({ agent: "codex", id: "github@openai-curated", name: "github", marketplace: "openai-curated", installPath: gh, skills: ["review"], mcp: ["gh"] }),
        entry({ agent: "codex", id: "ember@th-local", name: "ember", marketplace: "th-local", enabled: false }),
        entry({ agent: "codex", id: "docs@openai-bundled", name: "docs", marketplace: "openai-bundled" }),
      ];
    },
    pi: () => {
      const usage = join(root, "pi/npm/node_modules/@narumitw/pi-usage");
      skill(usage, "usage");
      const search = join(root, "pi/git/github.com/someone/pi-web-search");
      put(join(search, "package.json"), "{}");
      const local = join(root, "local/ext");
      put(join(local, "package.json"), JSON.stringify({ name: "@me/local-tools" }));
      const off = { extensions: [], skills: [], prompts: [], themes: [] };
      put(join(root, "pi/settings.json"), JSON.stringify({ packages: [
        "npm:@narumitw/pi-usage@1.2.0",
        { source: "git:github.com/someone/pi-web-search@v1", ...off },
        { source: local, extensions: [] },
        "C:\\Users\\me\\pkgs\\win-ext",
      ] }));
      return [
        entry({ agent: "pi", id: "npm:@narumitw/pi-usage@1.2.0", name: "pi-usage", installPath: usage, skills: ["usage"] }),
        entry({ agent: "pi", id: "git:github.com/someone/pi-web-search@v1", name: "pi-web-search", enabled: false, installPath: search }),
        entry({ agent: "pi", id: local, name: "local-tools", installPath: local }),
        entry({ agent: "pi", id: "C:\\Users\\me\\pkgs\\win-ext", name: "win-ext" }),
      ];
    },
  };

  it.each(Object.keys(fixtures) as PluginEntry["agent"][])("reads %s plugins into entries named by the agent's plugin name", async (agent) => {
    const want = fixtures[agent]();
    const env = { CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"), PI_CODING_AGENT_DIR: join(root, "pi") };
    const inv = await discoverInventory(device, { env, managedSettingsFile: join(root, "none.json"), run: async () => ({ status: 1, stdout: "", stderr: "" }), checkouts: [] });
    expect(inv.plugins).toEqual(want);
  });

  describe("plugins the organization turns on through server-managed settings", () => {
    const claudeDir = () => join(root, "claude");
    const installs = (plugins: Record<string, unknown>) =>
      put(join(claudeDir(), "plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins }));
    const scan = (prev?: DeviceInventory) => discoverInventory(device, {
      env: { CLAUDE_CONFIG_DIR: claudeDir(), CODEX_HOME: join(root, "none"), PI_CODING_AGENT_DIR: join(root, "none") },
      managedSettingsFile: join(root, "none.json"), run: async () => ({ status: 1, stdout: "", stderr: "" }), checkouts: [],
      previous: prev?.external, previousPlugins: prev?.plugins,
    });
    let orgPath: string;
    beforeEach(() => {
      orgPath = join(claudeDir(), "plugins/cache/acme/org-tools/0.2.0");
      skill(orgPath, "release-notes");
      put(join(claudeDir(), "remote-settings.json"), JSON.stringify({ enabledPlugins: { "org-tools@acme": true } }));
    });

    it("records the plugin as the organization's whether or not Claude holds an install record for it", async () => {
      const repo = join(root, "policy");
      installs({ "org-tools@acme": [{ scope: "managed", installPath: orgPath }] });
      const first = await scan();
      expect(first.plugins).toEqual([entry({
        agent: "claude", id: "org-tools@acme", name: "org-tools", marketplace: "acme", scope: "managed", installPath: orgPath, skills: ["release-notes"],
      })]);
      expect(first.external["plugin:org-tools"]).toMatchObject({
        owner: "organization, managed settings", scope: "everywhere", provides: ["skill:org-tools:release-notes"],
      });
      expect(writeInventory(repo, first)).toBe(true);

      installs({});
      const dropped = await scan(parseInventory("t", readFileSync(join(repo, "devices/t.toml"), "utf8")));
      expect(writeInventory(repo, dropped)).toBe(false);
    });

    it("leaves out a managed install record the policy no longer names", async () => {
      put(join(claudeDir(), "remote-settings.json"), JSON.stringify({ enabledPlugins: {} }));
      installs({ "org-tools@acme": [{ scope: "managed", installPath: orgPath }] });
      const inv = await scan();
      expect(inv.plugins).toEqual([]);
      expect(inv.external["plugin:org-tools"]).toBeUndefined();
    });
  });
});

describe("checkControl", () => {
  const rule = (verb: Ask["verb"], item: string): Ask => ({ verb, items: [item] });
  const entries = async () => discover();

  it("refuses a deny on a plugin skill, naming the entry", async () => {
    expect(checkControl(rule("deny", "skill:org-skills:query-db"), await entries())).toMatchObject({
      reason_code: "external_read_only",
      entry: "plugin:org-skills",
      item: "skill:org-skills:query-db",
      verb: "deny",
      owner: expect.stringMatching(/managed settings/),
    });
  });

  it.each([
    ["give", "skill:org-skills:executing-plans", true],
    ["only", "skill:org-skills:executing-plans", true],
    // items a repo ships take give, deny and only
    ["deny", "skill:pr", false],
    ["deny", "mcp:db", false],
    ["deny", "mcp:claude.ai Gmail", true],
    ["deny", "skill:own", false],
    ["give", "source:superpowers", false],
    ["deny", "skill:brainstorming", true],
  ] as const)("%s %s refused=%s", async (verb, item, refused) => {
    expect(checkControl(rule(verb, item), await entries()) !== null).toBe(refused);
  });

  it("refuses turning off a source while a Codex plugin serves its skills", async () => {
    const off: Ask = { verb: "deny", items: ["source:superpowers", "skill:brainstorming"] };
    expect(checkControl(off, await entries())).toMatchObject({
      entry: "plugin:superpowers", item: "source:superpowers", owner_action: expect.stringMatching(/codex plugin remove/),
    });
  });

  it.each([
    ["deny", ["claude"], false],
    ["deny", ["codex"], true],
    ["only", ["claude"], true],
  ] as const)("%s source:superpowers to agents %j refused=%s", async (verb, agents, refused) => {
    const r: Ask = { verb, items: ["source:superpowers"] };
    expect(checkControl(r, await entries(), new Set(), { agents: [...agents] }) !== null).toBe(refused);
  });

  it("lets a personal copy of a team skill name be given", async () => {
    expect(checkControl(rule("give", "skill:pr"), await entries(), new Set(["skill:pr"]))).toBeNull();
  });
});

describe("parseConnectors", () => {
  it.each([
    ["empty", "", []],
    ["garbage", "\u0000??\nnot a server\n: :\n", []],
    ["banner and non-connectors", "Checking MCP server health…\nfigma: npx figma - ✔ Connected\n", []],
    ["CRLF", "claude.ai Gmail: https://g/mcp - ✔ Connected\r\nclaude.ai Slack: https://s/mcp - ✘ Failed\r\n", ["Gmail", "Slack"]],
    ["unexpected status text", "claude.ai Notion: https://n/mcp - something new (beta)\n", ["Notion"]],
  ])("%s", (_n, stdout, names) => {
    expect(parseConnectors(stdout)).toEqual(names);
  });
});
