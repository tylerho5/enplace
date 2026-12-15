import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "../helpers/render-scope.js";
import type { Device } from "../../src/device.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { planUserOverrides } from "../../src/render/overrides.js";
import { ensurePinTree, fetchSource, pinTree } from "../../src/sources/cache.js";
import { parsePolicyAt } from "../../src/sources/catalog.js";
import { loadState } from "../../src/state.js";
import { tempDir } from "../helpers/git.js";
import { makeUpstream } from "../helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
  lib = join(home, "lib");
  mkdirSync(lib, { recursive: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const SKILLS = { "skills/cat/grilling/SKILL.md": "---\nname: grilling\n---\n", "skills/cat/sibling/SKILL.md": "---\nname: sibling\n---\n", "agents/x.md": "agent x\n" };
const FLAT = "{ claude = \"flat\", pi = \"flat\", codex = \"flat\" }";
const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });

function library(names: string[]) {
  for (const n of names) {
    mkdirSync(join(lib, n), { recursive: true });
    writeFileSync(join(lib, n, "SKILL.md"), `---\nname: ${n}\n---\n`);
  }
}

async function source(alias: string, files: Record<string, string>, extra = "", fetched = true) {
  const up = makeUpstream(files);
  const pin = up.head();
  if (fetched) {
    expect((await fetchSource(alias, up.url)).state).toBe("ok");
    await ensurePinTree(alias, pin);
  }
  const modes = /modes\s*=/.test(extra) ? "" : `modes = ${FLAT}\n`;
  return `[sources.${alias}]\nrepo = ${JSON.stringify(up.url)}\npin = "${pin}"\nskills_path = "skills"\n${modes}${extra}\n`;
}

const skills = (...names: string[]) => `[skills]\n${names.map((n) => `${n} = {}\n`).join("")}`;
// A source table with no reach keys reaches everywhere; agents = [] turns it off.
const turnOff = (text: string, alias: string) => text.replace(`[sources.${alias}]\n`, `[sources.${alias}]\nagents = []\n`);

async function sync(text: string) {
  const { policy, errors } = parsePolicyAt(lib, text);
  expect(errors).toEqual([]);
  const state = loadState();
  const plan = await planLinks(policy, device(), await renderScope(device()), state);
  const result = await applyLinks(plan.actions, state);
  return { plan, result, needsYou: [...plan.needsYou, ...result.needsYou] };
}

function linksUnder(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "lib" || name === ".cache") continue;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) out.push(p.slice(home.length + 1));
    else if (st.isDirectory()) linksUnder(p, out);
  }
  return out.sort();
}

const treeOf = (alias: string, text: string) => {
  const pin = /pin = "([0-9a-f]{40})"/.exec(text.slice(text.indexOf(`[sources.${alias}]`)))![1]!;
  return pinTree(alias, pin);
};

describe("flat source links", () => {
  it("links a flat skill into the pinned tree", async () => {
    const text = (await source("matt", SKILLS));
    const { plan } = await sync(text);
    const link = join(home, ".claude/skills/grilling");
    expect(realpathSync(link)).toBe(realpathSync(join(treeOf("matt", text), "skills/cat/grilling")));
    const action = plan.actions.find((a) => a.kind === "link" && a.path === link);
    expect(action && action.kind === "link" && isAbsolute(action.target)).toBe(true);
  });

  it("resolves relative paths against the source tree", async () => {
    const text = (await source("matt", SKILLS));
    await sync(text);
    const link = join(home, ".claude/skills/grilling");
    expect(readFileSync(link + "/../../../agents/x.md", "utf8")).toBe(readFileSync(join(treeOf("matt", text), "agents/x.md"), "utf8"));
  });

  it("links only picked skills", async () => {
    const text = (await source("matt", SKILLS, `pick = ["grilling"]\n`));
    await sync(text);
    expect(existsSync(join(home, ".claude/skills/grilling"))).toBe(true);
    expect(existsSync(join(home, ".claude/skills/sibling"))).toBe(false);
  });

  it("turns every skill off when the source is denied", async () => {
    const text = (await source("matt", SKILLS));
    await sync(text);
    expect(linksUnder(home).length).toBeGreaterThan(0);
    const { plan } = await sync(turnOff(text, "matt"));
    expect(plan.actions.filter((a) => a.kind === "unlink").length).toBeGreaterThan(0);
    expect(linksUnder(home)).toEqual([]);
  });

  it("gives native agents no flat link", async () => {
    const text = (await source("matt", SKILLS, `modes = { claude = "native", pi = "native", codex = "flat" }\n`));
    await sync(text);
    expect(linksUnder(home)).toEqual([".codex/skills/grilling", ".codex/skills/sibling"]);
  });

  describe("name clash", () => {
    const clashes = {
      "library and source": async () => {
        library(["grilling"]);
        return { text: (await source("matt", SKILLS)) + skills("grilling"), off: "matt", names: ["the library", "source:matt"] };
      },
      "two sources": async () => {
        const text = (await source("matt", SKILLS)) + (await source("other", { "skills/grilling/SKILL.md": "---\nname: grilling\n---\nother\n" }));
        return { text, off: "matt", names: ["source:matt", "source:other"] };
      },
    };
    it.each(Object.entries(clashes))("%s links neither copy and the other links once one is denied", async (_n, setup) => {
      const { text, off, names } = await setup();
      const { needsYou } = await sync(text);
      expect(linksUnder(home).filter((p) => p.endsWith("/grilling"))).toEqual([]);
      const clash = needsYou.filter((n) => n.reason_code === "skill_clash");
      expect(clash).toHaveLength(1);
      for (const name of names) expect(clash[0]!.action).toContain(name);

      const after = await sync(turnOff(text, off));
      expect(after.needsYou.filter((n) => n.reason_code === "skill_clash")).toEqual([]);
      expect(planUserOverrides(parsePolicyAt(lib, turnOff(text, off)).policy, loadState())).toEqual([]);
      expect(linksUnder(home)).toContain(".claude/skills/grilling");
    });
  });

  it("a source: grant never exposes an ungranted library folder of the same name", async () => {
    library(["grilling"]);
    const text = (await source("matt", SKILLS));
    const on = await sync(text);
    expect(on.needsYou.filter((n) => n.reason_code === "skill_clash")).toEqual([]);
    expect(realpathSync(join(home, ".claude/skills/grilling"))).toBe(realpathSync(join(treeOf("matt", text), "skills/cat/grilling")));

    const off = await sync(turnOff(text, "matt"));
    expect(off.needsYou.filter((n) => n.reason_code === "skill_clash")).toEqual([]);
    expect(linksUnder(home).filter((p) => p.endsWith("/grilling"))).toEqual([]);
  });

  it.each([
    ["tree not fetched", async () => (await source("matt", SKILLS, "", false)) + skills("keep"), "source_unavailable"],
    ["pick names a missing skill", async () => (await source("matt", SKILLS, `pick = ["grilling", "nope"]\n`)) + skills("keep"), "source_pick_missing"],
  ])("%s is reported and library skills still link", async (_n, build, code) => {
    library(["keep"]);
    const { needsYou } = await sync(await build());
    expect(needsYou.filter((n) => n.reason_code === code)).toHaveLength(1);
    expect(existsSync(join(home, ".claude/skills/keep"))).toBe(true);
  });

  it("keeps the installed links of a source whose new pin is not fetched yet", async () => {
    const text = await source("matt", SKILLS);
    await sync(text);
    const link = join(home, ".claude/skills/grilling");
    const moved = text.replace(/pin = "[0-9a-f]{40}"/, `pin = "${"a".repeat(40)}"`);
    const { plan, needsYou } = await sync(moved);
    expect(plan.actions.filter((a) => a.kind === "unlink")).toEqual([]);
    expect(needsYou.filter((n) => n.reason_code === "source_unavailable")).toHaveLength(1);
    expect(realpathSync(link)).toBe(realpathSync(join(treeOf("matt", text), "skills/cat/grilling")));
  });

  it.each([
    ["duplicate names", { ...SKILLS, "skills/x/dup/SKILL.md": "a", "skills/y/dup/SKILL.md": "b" }, "source_skill_duplicate"],
    ["unsafe name", { ...SKILLS, "skills/bad name/SKILL.md": "a" }, "source_skill_unsafe"],
  ])("%s is reported and the rest of the source renders", async (_n, files, code) => {
    const { needsYou } = await sync((await source("matt", files)));
    expect(needsYou.filter((n) => n.reason_code === code)).toHaveLength(1);
    expect(existsSync(join(home, ".claude/skills/grilling"))).toBe(true);
  });
});
