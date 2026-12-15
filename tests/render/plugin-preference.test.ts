import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import { discoverCheckouts, type Device } from "../../src/device.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { applyOverrides, planOverrides } from "../../src/render/overrides.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
let a: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  lib = join(home, "lib");
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/trust.json"), JSON.stringify({ [home]: true }));
  a = checkout("code/a", "git@github.com:o/a.git");
  write(join(lib, "executing-plans", "SKILL.md"), "---\nname: executing-plans\n---\n");
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function checkout(rel: string, origin: string): string {
  const dir = join(home, rel);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", origin);
  return dir;
}

const json = (p: string) => JSON.parse(readFileSync(p, "utf8")) as { skillOverrides?: Record<string, string> };
const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });

interface Rendered {
  needsYou: { reason_code: string; action: string }[];
  unchanged: { reason_code: string; reason: string }[];
}

async function render(text: string): Promise<Rendered> {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const links = await planLinks(policy, device(), await renderScope(device()), state);
  const linkRes = await applyLinks(links.actions, state);
  const out: Rendered = { needsYou: [...links.needsYou, ...linkRes.needsYou], unchanged: [...links.unchanged] };
  for (const co of await discoverCheckouts(device())) {
    const ov = await planOverrides(policy, device(), co, state);
    const ovRes = await applyOverrides(ov.actions, state);
    out.needsYou.push(...ov.needsYou, ...ovRes.needsYou);
  }
  return out;
}

const GIVE = `[skills]\nexecuting-plans = {}\n`;
const inventory = (scope: string) => write(join(lib, "devices/t.toml"),
  `[[plugins]]\nagent = "claude"\nid = "org@m"\nname = "org"\nmarketplace = "m"\n${scope}skills = ["executing-plans"]\nmcp = []\n`);
const overrides = (dir: string) => {
  const file = join(dir, ".claude/settings.local.json");
  return existsSync(file) ? (json(file).skillOverrides ?? {}) : {};
};

describe("Claude and a plugin that delivers a library skill", () => {
  it("keeps the personal copy at user scope and turns it off in the repo the plugin is installed for", async () => {
    const b = checkout("code/b", "git@github.com:o/b.git");
    inventory(`scope = "project"\nprojects = [${JSON.stringify(a)}]\nenabled = false\n`);
    const { needsYou, unchanged } = await render(GIVE);
    expect(needsYou).toEqual([]);
    expect(existsSync(join(home, ".claude/skills/executing-plans"))).toBe(true);
    expect(overrides(a)).toEqual({ "executing-plans": "off" });
    expect(overrides(b)).toEqual({});
    expect(unchanged.filter((u) => u.reason_code === "duplicate_skipped").map((u) => u.reason)).toEqual([
      expect.stringContaining("deny plugin:org --agent claude --repo github.com/o/a"),
    ]);
  });

  it("links the personal copy only in a repo that turns off a plugin on at user scope", async () => {
    inventory(`scope = "user"\nprojects = []\nenabled = true\n`);
    await render(`${GIVE}[plugins]\norg = { on = [{ agents = { except = ["claude"] } }, { agents = ["claude"], repos = { except = ["github.com/o/a"] } }] }\n`);
    expect(existsSync(join(home, ".claude/skills/executing-plans"))).toBe(false);
    expect(existsSync(join(a, ".claude/skills/executing-plans"))).toBe(true);
    expect(overrides(a)).toEqual({});
  });
});
