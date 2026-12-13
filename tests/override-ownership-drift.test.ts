import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { replaceCodexPart, skillsConfigBody, SKILLS_PART } from "../src/agents/codex.js";
import { run } from "../src/cli.js";
import { installClaudePlugin, setupCli, type Fixture } from "./helpers/cli-fixture.js";
import { git } from "./helpers/git.js";

// A settings file that already holds the overrides the policy wants, with no ownership recorded for them, is what a
// tool that copies the file leaves behind: Claude Code copies .claude/settings.local.json into each agent worktree.
// Sync and status must agree about such a file.

let fx: Fixture;
afterEach(() => fx?.restore());

type Json = {
  changed: { operation: string; summary: string }[];
  unchanged: { reason_code: string; reason: string }[];
  needs_you: { reason_code: string; action: string }[];
};
const cmd = async (...argv: string[]) => JSON.parse((await run([...argv, "--json"], fx.deps)).stdout) as Json;
const drift = (out: Json) => [...out.unchanged, ...out.needs_you].filter((x) => x.reason_code === "config_drift");

const BILLING = "github.com/acme/billing-worker";
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe("a worktree whose settings.local.json is a copy of the main checkout's", () => {
  it("is not reported as drift once sync has run", async () => {
    fx = setupCli(`[skills]\npr = { repos = { except = ["${BILLING}"] } }\n`);
    git(fx.billing, "commit", "-q", "--allow-empty", "-m", "init");
    await cmd("sync");
    const main = join(fx.billing, ".claude/settings.local.json");
    expect(JSON.parse(readFileSync(main, "utf8"))).toEqual({ skillOverrides: { pr: "off" } });

    const worktree = join(fx.billing, ".claude/worktrees/agent-1");
    git(fx.billing, "worktree", "add", "-q", "-b", "agent-1", worktree);
    write(join(worktree, ".claude/settings.local.json"), readFileSync(main, "utf8"));

    await cmd("sync");
    expect(drift(await cmd("status"))).toEqual([]);
  }, 180_000);
});

interface Row {
  name: string;
  policy: string;
  files?: Record<string, string>;
  setup?: (f: Fixture) => void;
  // the file the user or a copying tool leaves holding exactly what the policy wants
  file: (f: Fixture) => string;
  wanted: (f: Fixture) => string;
  // every file the second sync must leave untouched
  also?: (f: Fixture) => string[];
  // set where this row fails because status reports drift that sync never clears
  drift?: true;
  // set where the file holds the opposite of what the policy wants: sync and status both ask the user, and neither overwrites it
  wrong?: { entry: string; had: string; want: string };
  // a policy that stops wanting the entry the file holds: sync keeps the line and asks the user to remove it
  dropped?: { policy: string; entry: string };
}

const local = (f: Fixture) => join(f.billing, ".claude/settings.local.json");
const codexConfig = (f: Fixture) => join(f.home, ".codex/config.toml");
const repoCopy = (f: Fixture) => write(join(f.billing, ".agents/skills/pr/SKILL.md"), "---\nname: pr\ndescription: team\n---\n");
const repoCopyPath = (f: Fixture) => join(f.billing, ".agents/skills/pr/SKILL.md");
// Claude reads the checkout's skills through a folder it shares with other agents.
const sharedFolder = (f: Fixture) => {
  mkdirSync(join(f.billing, ".agents/skills"), { recursive: true });
  mkdirSync(join(f.billing, ".claude"), { recursive: true });
  symlinkSync("../.agents/skills", join(f.billing, ".claude/skills"), "junction");
};
const FALLBACK = `[skills]\npr = { agents = ["claude"], repos = ["${BILLING}"] }\n`;
const barOffInBilling = `[plugins]\nbar = { on = [{ agents = { except = ["claude"] } }, { agents = ["claude"], repos = { except = ["${BILLING}"] } }] }\n`;
const barInventory = `[[plugins]]\nagent = "claude"\nid = "bar@m1"\nname = "bar"\nmarketplace = "m1"\nscope = "user"\nprojects = []\nenabled = true\nskills = []\nmcp = []\n`;

// One row per override format enplace writes.
const ROWS: Row[] = [
  {
    name: "claude skillOverrides off in a checkout", drift: true,
    policy: `[skills]\npr = { repos = { except = ["${BILLING}"] } }\n`,
    file: local, wanted: () => jsonText({ skillOverrides: { pr: "off" } }),
    dropped: { policy: `[skills]\npr = {}\n`, entry: "pr" },
  },
  {
    name: "claude skillOverrides on in a checkout", drift: true,
    policy: FALLBACK, setup: sharedFolder,
    file: local, wanted: () => jsonText({ skillOverrides: { pr: "on" } }), also: (f) => [join(f.home, ".claude/settings.json")],
  },
  {
    name: "claude skillOverrides off in the user settings",
    policy: FALLBACK, setup: sharedFolder,
    file: (f) => join(f.home, ".claude/settings.json"), wanted: () => jsonText({ skillOverrides: { pr: "off" } }), also: (f) => [local(f)],
  },
  {
    name: "claude disabledMcpjsonServers list", drift: true,
    policy: `[mcp.probe]\ncommand = "node"\nagents = ["pi"]\n`,
    // tracked, so sync leaves the server to the repo instead of capturing it
    setup: (f) => {
      write(join(f.billing, ".mcp.json"), JSON.stringify({ mcpServers: { probe: { command: "node" } } }));
      git(f.billing, "add", ".mcp.json");
      git(f.billing, "commit", "-q", "-m", "mcp");
    },
    file: local, wanted: () => jsonText({ disabledMcpjsonServers: ["probe"] }),
    dropped: { policy: `[mcp.probe]\ncommand = "node"\nagents = ["claude", "pi"]\n`, entry: "probe" },
  },
  {
    name: "pi skills list", drift: true,
    policy: `[skills]\npr = { agents = ["pi"] }\n`, setup: repoCopy,
    file: (f) => join(f.billing, ".pi/settings.json"), wanted: () => jsonText({ skills: ["!pr"] }), also: (f) => [codexConfig(f)],
    dropped: { policy: `[skills]\nto-spec = {}\n`, entry: "!pr" },
  },
  {
    name: "codex skills-config entry written by hand outside the managed region",
    policy: `[skills]\npr = { agents = ["codex"] }\n`, setup: repoCopy,
    file: codexConfig, wanted: (f) => `[[skills.config]]\npath = ${JSON.stringify(repoCopyPath(f))}\nenabled = false\n`,
    also: (f) => [join(f.billing, ".pi/settings.json")],
  },
  {
    name: "codex skills-config region with no hash stamp",
    policy: `[skills]\npr = { agents = ["codex"] }\n`, setup: repoCopy,
    file: codexConfig, wanted: (f) => replaceCodexPart("", SKILLS_PART, skillsConfigBody([repoCopyPath(f)])),
    also: (f) => [join(f.billing, ".pi/settings.json")],
  },
  {
    name: "claude skillOverrides holding on where the policy wants off", drift: true,
    policy: `[skills]\npr = { repos = { except = ["${BILLING}"] } }\n`,
    file: local, wanted: () => jsonText({ skillOverrides: { pr: "on" } }), wrong: { entry: "pr", had: "on", want: "off" },
  },
  {
    name: "claude skillOverrides holding off where the policy wants on", drift: true,
    policy: FALLBACK, setup: sharedFolder,
    file: local, wanted: () => jsonText({ skillOverrides: { pr: "off" } }), also: (f) => [join(f.home, ".claude/settings.json")],
    wrong: { entry: "pr", had: "off", want: "on" },
  },
  {
    name: "claude enabledPlugins entry for a plugin turned off in a checkout",
    policy: barOffInBilling, files: { "devices/macbook.toml": barInventory }, setup: (f) => installClaudePlugin(f.home, "bar@m1", []),
    file: local, wanted: () => jsonText({ enabledPlugins: { "bar@m1": false } }),
  },
];

const TITLED = ROWS.map((r) => ({ ...r, title: r.drift ? `[drift bug] ${r.name}` : r.name }));

describe("a file that already holds the overrides the policy wants", () => {
  it.each(TITLED)("$title: sync then status shows no drift, and a second sync writes nothing", async (row) => {
    fx = setupCli(row.policy, row.files);
    row.setup?.(fx);
    const file = row.file(fx);
    write(file, row.wanted(fx));
    const watched = [file, ...(row.also?.(fx) ?? [])];
    const bytes = () => watched.map(read);

    await cmd("sync");
    expect(drift(await cmd("status")), `status after sync, ${file}`).toEqual([]);

    const settled = bytes();
    const second = await cmd("sync");
    expect(second.changed).toEqual([]);
    expect(bytes()).toEqual(settled);
  }, 240_000);
});

describe("a file that holds the opposite of what the policy wants", () => {
  it.each(ROWS.filter((r) => r.wrong))("$name: sync and status both ask the user, and nothing is overwritten", async (row) => {
    fx = setupCli(row.policy, row.files);
    row.setup?.(fx);
    const file = row.file(fx);
    const held = row.wanted(fx);
    write(file, held);

    const synced = await cmd("sync");
    const status = await cmd("status");

    const { entry, had, want } = row.wrong!;
    for (const [where, out] of [["sync", synced], ["status", status]] as const) {
      const need = out.needs_you.find((n) => n.reason_code === "hand_override_conflict");
      expect(need, `${where} needs_you`).toBeDefined();
      for (const part of [file, entry, `"${had}"`, `"${want}"`]) expect(need!.action).toContain(part);
    }
    expect(drift(status)).toEqual([]);
    expect(read(file)).toBe(held);
  }, 240_000);
});

describe("a policy that stops wanting an entry the file held by hand", () => {
  it.each(ROWS.filter((r) => r.dropped))("$name: sync keeps the line and asks the user to remove it", async (row) => {
    fx = setupCli(row.policy, row.files);
    row.setup?.(fx);
    const file = row.file(fx);
    const held = row.wanted(fx);
    write(file, held);
    await cmd("sync");

    write(join(fx.clone, "enplace.toml"), row.dropped!.policy);
    git(fx.clone, "commit", "-qam", "drop the entry");
    git(fx.clone, "push", "-q");
    const out = await cmd("sync");

    const left = out.needs_you.find((n) => n.reason_code === "hand_override_left");
    expect(left, "sync needs_you").toBeDefined();
    expect(left!.action).toContain(file);
    expect(left!.action).toContain(row.dropped!.entry);
    expect(read(file)).toBe(held);
    expect(drift(await cmd("status"))).toEqual([]);
  }, 240_000);
});
