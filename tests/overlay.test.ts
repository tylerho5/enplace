import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderScope } from "./helpers/render-scope.js";
import { parkCommand } from "../src/commands/park.js";
import { checkoutAt, type Device } from "../src/device.js";
import { editFile } from "../src/fsedit.js";
import { gitHook } from "../src/hooks/git.js";
import { journalFile, readJournal } from "../src/journal.js";
import { handBack, inspectOverlays, lostOverlay, OverlayBusyError, OverlayHandEditedError, overlayGate, overlayWriter, ownedItems, parkOverlays, preflightOverlays, readOverlay, settleOverlays, takeOverOverlay } from "../src/overlay.js";
import { unreadOverlay } from "../src/overlay-readers.js";
import { parsePolicy } from "../src/policy/parse.js";
import { activeAgents, loadRegistry } from "../src/agents/registry.js";
import { writeInventory, type DeviceInventory } from "../src/inventory.js";
import { applyMcp, planMcp } from "../src/render/mcp.js";
import { applyOverrides, exactLost, planOverrides } from "../src/render/overrides.js";
import { planPlugins } from "../src/render/plugins.js";
import { loadState, saveState, type State } from "../src/state.js";
import { sync } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { makeUpstream, type Upstream } from "./helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
const BASE = `{\n  "theme": "dark"\n}\n`;
const POLICY = "[skills]\npr = {}\n";
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
let repo: string;
let up: Upstream;

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const trust = (...dirs: string[]) => write(join(home, ".pi/agent/trust.json"), JSON.stringify(Object.fromEntries(dirs.map((d) => [d, true]))));
const piFile = (wt = repo) => join(wt, ".pi/settings.json");
const read = (p: string) => readFileSync(p, "utf8");
const flagged = (wt = repo) => git(wt, "ls-files", "-v", "--", ".pi/settings.json").startsWith("S ");
const asIndex = (wt = repo) => git(wt, "hash-object", ".pi/settings.json") === git(wt, "rev-parse", ":.pi/settings.json");
const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const tryGit = (cwd: string, ...args: string[]) => {
  try {
    git(cwd, ...args);
    return null;
  } catch (e) {
    return String((e as { stderr?: string }).stderr ?? e);
  }
};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
  lib = join(home, "lib");
  write(join(lib, "pr/SKILL.md"), "---\nname: pr\n---\nmine\n");
  up = makeUpstream({ ".agents/skills/pr/SKILL.md": "---\nname: pr\n---\nteam\n", ".pi/settings.json": BASE });
  repo = join(home, "code/app");
  git(home, "clone", "-q", up.bare, repo);
  // An identity a policy can name, still fetching from the local upstream.
  git(repo, "config", "remote.origin.url", "git@github.com:o/app.git");
  git(repo, "config", `url.${up.url}.insteadOf`, "git@github.com:o/app.git");
  trust(repo);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// The order sync runs: preflight, plan and apply, settle.
async function render(text = POLICY, at = repo, inventory?: DeviceInventory) {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const all = () => true;
  const co = await checkoutAt(at);
  const pre = await preflightOverlays(state, all, { worktrees: co.worktrees, exact: () => exactLost(policy, device(), [co], state, process.env) });
  const plan = await planOverrides(policy, device(), co, state);
  if (inventory) {
    const registry = loadRegistry(policy);
    const p = await planPlugins({ policy, inventory, registry, agents: activeAgents(policy).filter((a) => registry[a]), state, checkout: co });
    plan.actions.push(...p.actions);
    plan.needsYou.push(...p.needsYou);
  }
  const res = await applyOverrides(plan.actions, state);
  const end = await settleOverlays(state, all);
  saveState(state);
  return {
    state,
    needsYou: [...pre.needsYou, ...plan.needsYou, ...res.needsYou, ...end.needsYou],
    unchanged: [...pre.unchanged, ...plan.unchanged, ...res.unchanged, ...end.unchanged],
  };
}

const writeDevice = () => {
  write(join(home, ".config/enplace/device.toml"), `device = "t"
repo = ${JSON.stringify(lib)}
search_roots = [${JSON.stringify(join(home, "code"))}]
`);
  write(join(lib, "enplace.toml"), POLICY);
};

const codes = (xs: { reason_code: string }[]) => xs.map((x) => x.reason_code);

const loseRecord = (file = piFile()) => {
  const state: State = loadState();
  for (const map of [state.keys, state.hashes]) for (const k of Object.keys(map)) if (k.includes(file)) delete map[k];
  saveState(state);
};

describe("overlay on a tracked file", () => {
  it("edits a clean tracked file under skip-worktree and records the index blob", async () => {
    const { state, needsYou } = await render();
    expect(needsYou).toEqual([]);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", skills: ["!pr"] });
    expect(flagged()).toBe(true);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(readOverlay(state, piFile())?.base).toBe(git(repo, "rev-parse", ":.pi/settings.json"));
  });

  it.each([
    ["an unstaged edit", () => write(piFile(), `${BASE} `)],
    ["a staged edit", () => {
      write(piFile(), `${BASE} `);
      git(repo, "add", ".pi/settings.json");
    }],
    ["an edit hidden by assume-unchanged", () => {
      git(repo, "update-index", "--assume-unchanged", "--", ".pi/settings.json");
      write(piFile(), `${BASE} `);
    }],
  ])("refuses a file with %s", async (_, dirty) => {
    dirty();
    const before = read(piFile());
    const { needsYou } = await render();
    expect(codes(needsYou)).toEqual(["tracked_file_dirty"]);
    expect(read(piFile())).toBe(before);
    expect(flagged()).toBe(false);
  });

  it("refuses a worktree with sparse checkout", async () => {
    git(repo, "config", "core.sparseCheckout", "true");
    expect(codes((await render()).needsYou)).toEqual(["sparse_checkout"]);
    expect(read(piFile())).toBe(BASE);
  });

  it("refuses a skip-worktree flag it did not set", async () => {
    git(repo, "update-index", "--skip-worktree", "--", ".pi/settings.json");
    expect(codes((await render()).needsYou)).toEqual(["skip_worktree_foreign"]);
    expect(read(piFile())).toBe(BASE);
  });

  it("takes its own edit back when the record of it is lost", async () => {
    await render();
    const mine = read(piFile());
    loseRecord();
    const { state, needsYou } = await render();
    expect(needsYou).toEqual([]);
    expect(read(piFile())).toBe(mine);
    expect(readOverlay(state, piFile())).toMatchObject({ rel: ".pi/settings.json" });
    expect(readOverlay(state, piFile())?.yours).toBeUndefined();
    expect((await render("")).needsYou).toEqual([]);
    expect(read(piFile())).toBe(BASE);
    expect(flagged()).toBe(false);
  });

  const shipAbc = () => {
    write(join(lib, "abc/SKILL.md"), "---\nname: abc\n---\nmine\n");
    up.commit({ ".agents/skills/abc/SKILL.md": "---\nname: abc\n---\nteam\n" });
    git(repo, "pull", "-q");
  };
  const BOTH = "[skills]\nabc = {}\npr = {}\n";

  it("takes its own edit back when the list grew in another order than one write makes", async () => {
    shipAbc();
    await render();
    await render(BOTH);
    const mine = read(piFile());
    expect(JSON.parse(mine).skills).toEqual(["!pr", "!abc"]);
    loseRecord();
    const { state, needsYou, unchanged } = await render(BOTH);
    expect(needsYou).toEqual([]);
    expect(codes(unchanged)).not.toContain("overlay_recovered");
    expect(read(piFile())).toBe(mine);
    expect(readOverlay(state, piFile())).not.toBeNull();
    expect(readOverlay(state, piFile())?.yours).toBeUndefined();
  }, 60_000);

  it("ignores the order of a map's entries too, and nothing else", async () => {
    const written = (skills: object) => JSON.stringify({ theme: "dark", skillOverrides: skills }, null, 2) + "\n";
    const lost = () => lostOverlay(repo, piFile(), loadState(), "skillOverrides", () => written({ abc: "off", pr: "off" }));
    git(repo, "update-index", "--skip-worktree", "--", ".pi/settings.json");
    write(piFile(), written({ pr: "off", abc: "off" }));
    expect(await lost()).not.toBeNull();
    write(piFile(), written({ pr: "on", abc: "off" }));
    expect(await lost()).toBeNull();
  });

  it("takes over a file whose list is behind the policy when its record is lost, and says so once", async () => {
    shipAbc();
    await render();
    loseRecord();
    const { state, needsYou, unchanged } = await render(BOTH);
    expect(needsYou).toEqual([]);
    expect(unchanged.filter((u) => u.reason_code === "overlay_recovered").map((u) => u.reason)).toEqual([expect.stringContaining(piFile())]);
    expect(JSON.parse(read(piFile())).skills).toEqual(["!pr", "!abc"]);
    expect(readOverlay(state, piFile())?.yours).toBeDefined();
    expect(codes((await render(BOTH)).unchanged)).not.toContain("overlay_recovered");
    await render("");
    expect(JSON.parse(read(piFile())).skills).toEqual(["!pr"]);
  }, 60_000);

  it("keeps your extra key when it takes over a file whose record is lost", async () => {
    await render();
    loseRecord();
    write(piFile(), JSON.stringify({ ...JSON.parse(read(piFile())), editor: "vim" }, null, 2) + "\n");
    const { needsYou } = await render();
    expect(needsYou).toEqual([]);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", editor: "vim", skills: ["!pr"] });
    await render("");
    expect(JSON.parse(read(piFile()))).toMatchObject({ editor: "vim" });
  });

  it("refuses a flagged file with its own edits and no journal entry", async () => {
    await render();
    loseRecord();
    rmSync(journalFile());
    const edited = JSON.stringify({ ...JSON.parse(read(piFile())), editor: "vim" }, null, 2) + "\n";
    write(piFile(), edited);
    expect(codes((await render()).needsYou)).toEqual(["skip_worktree_foreign"]);
    expect(read(piFile())).toBe(edited);
  });

  it("recovers a lost record through sync, and reports only a take-over", async () => {
    write(join(home, ".config/enplace/device.toml"), `device = "t"\nrepo = ${JSON.stringify(lib)}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n\n[triggers]\ntimer = false\nwatch = false\ngit_hooks = false\nserve = false\n`);
    write(join(lib, "enplace.toml"), POLICY);
    git(lib, "init", "-q", "-b", "main");
    git(lib, "add", "-A");
    git(lib, "commit", "-qm", "seed");
    const run = () => sync({ scope: "all", quiet: false }, {
      env: process.env, cwd: home, getSecret: async () => null, setSecret: async () => undefined, managedSettingsFile: join(home, "managed-settings.json"),
    });
    const notes = async () => {
      const r = await run();
      expect(codes(r.needsYou)).not.toContain("skip_worktree_foreign");
      return codes(r.unchanged).filter((c) => c === "overlay_recovered");
    };
    await run();
    expect(flagged()).toBe(true);
    loseRecord();
    expect(await notes()).toEqual([]);
    expect(readOverlay(loadState(), piFile())?.yours).toBeUndefined();
    loseRecord();
    write(piFile(), JSON.stringify({ ...JSON.parse(read(piFile())), editor: "vim" }, null, 2) + "\n");
    expect(await notes()).toEqual(["overlay_recovered"]);
    expect(await notes()).toEqual([]);
  }, 60_000);

  it("keeps the record while git cannot clear the flag", async () => {
    const { state } = await render();
    const release = () => settleOverlays(state, () => true, { unread: () => ({ why: "agent" }) });
    const lock = join(repo, ".git/index.lock");
    write(lock, "");
    await release();
    expect(flagged()).toBe(true);
    expect(readOverlay(state, piFile())).not.toBeNull();
    rmSync(lock);
    await release();
    expect(flagged()).toBe(false);
    expect(readOverlay(state, piFile())).toBeNull();
    expect(read(piFile())).toBe(BASE);
  });

  it("refuses when the agent does not trust the worktree", async () => {
    trust();
    expect(codes((await render()).needsYou)).toEqual(["pi_untrusted"]);
    expect(flagged()).toBe(false);
  });

  it("reports missing trust even when repo copies match yours", async () => {
    write(join(repo, ".agents/skills/pr/SKILL.md"), read(join(lib, "pr/SKILL.md")));
    git(repo, "commit", "-qam", "same copy");
    trust();
    expect(codes((await render()).needsYou)).toEqual(["pi_untrusted"]);
    expect(flagged()).toBe(false);
  });

  it("does not see a clean file as dirty under core.autocrlf", async () => {
    git(repo, "config", "core.autocrlf", "true");
    rmSync(piFile());
    git(repo, "checkout", "--", ".pi/settings.json");
    expect(read(piFile())).toContain("\r\n");
    expect((await render()).needsYou).toEqual([]);
    expect(flagged()).toBe(true);
  });

  it("keeps the overlay while one of two levers in the file needs it, and puts the repo's package entry back", async () => {
    up.commit({ ".pi/settings.json": `{\n  "packages": ["npm:foo"]\n}\n` });
    git(repo, "pull", "-q");
    const inv: DeviceInventory = {
      device: "t", observedAt: "", external: {},
      plugins: [{ agent: "pi", id: "npm:foo", name: "foo", marketplace: null, scope: "user", projects: [], enabled: true, installPath: null, skills: [], mcp: [] }],
    };
    const off = `${POLICY}\n[plugins]\nfoo = { on = [{ agents = { except = ["pi"] } }, { agents = ["pi"], repos = { except = ["github.com/o/app"] } }] }\n`;
    expect((await render(off, repo, inv)).needsYou).toEqual([]);
    const both = JSON.parse(read(piFile()));
    expect(both.skills).toEqual(["!pr"]);
    expect(both.packages[0]).toMatchObject({ source: "npm:foo", autoload: false });
    await render(POLICY, repo, inv);
    expect(JSON.parse(read(piFile()))).toEqual({ packages: ["npm:foo"], skills: ["!pr"] });
    expect(flagged()).toBe(true);
    await render("", repo, inv);
    expect(flagged()).toBe(false);
    expect(asIndex()).toBe(true);
  }, 60_000);

  it("releases the file when the policy stops needing the entry", async () => {
    await render();
    const { state } = await render("");
    expect(flagged()).toBe(false);
    expect(asIndex()).toBe(true);
    expect(readOverlay(state, piFile())).toBeNull();
  });

  it("parks a file upstream changed, so pull succeeds, then re-applies on the new base", async () => {
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    const refusal = tryGit(repo, "pull", "-q");
    expect(refusal).toMatch(/local changes to the following files would be overwritten/);
    expect(git(repo, "status", "--porcelain")).toBe("");
    const parked = await render();
    expect(codes(parked.unchanged)).toContain("overlay_parked");
    expect(flagged()).toBe(false);
    expect(tryGit(repo, "pull", "-q")).toBeNull();
    await render();
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", model: "x", skills: ["!pr"] });
    expect(flagged()).toBe(true);
  }, 60_000);

  it("keeps an upstream-parked file parked across a local commit until the change is merged", async () => {
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    await render();
    write(join(repo, "other.txt"), "x\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-qm", "local");
    await render();
    expect(flagged()).toBe(false);
    expect(tryGit(repo, "pull", "-q", "--no-rebase")).toBeNull();
    await render();
    expect(flagged()).toBe(true);
  });

  it("does not park for a local commit that upstream lacks", async () => {
    write(piFile(), `{\n  "theme": "light"\n}\n`);
    git(repo, "commit", "-qam", "local");
    await render();
    const again = await render();
    expect(codes(again.unchanged)).not.toContain("overlay_parked");
    expect(flagged()).toBe(true);
  });

  it("leaves a hand edit alone, and park keeps it and lets git see it", async () => {
    await render();
    const mine = read(piFile()).replace("dark", "light");
    write(piFile(), mine);
    expect(codes((await render()).needsYou)).toEqual(["overlay_hand_edited"]);
    expect(read(piFile())).toBe(mine);
    const state = loadState();
    const res = await parkOverlays(state, () => true, false);
    saveState(state);
    expect(res.released.map((r) => r.items)).toEqual([["skill:pr"]]);
    expect(flagged()).toBe(false);
    expect(read(piFile())).toBe(mine);
    expect(git(repo, "status", "--porcelain")).toBe("M .pi/settings.json");
  });

  it("claims no release while git cannot clear the flag on a hand-edited file, and releases it on the next park", async () => {
    await render();
    const mine = read(piFile()).replace("dark", "light");
    write(piFile(), mine);
    const park = () => parkCommand({ argv: [], flags: { json: false, dryRun: false, yes: false }, deps: { cwd: repo } }, [], { all: false, undo: false });
    const releases = () => readJournal().filter((e) => e.event === "overlay" && e.after === "released").length;
    const lock = join(repo, ".git/index.lock");
    write(lock, "");

    const first = await park();
    expect(first.changed).toEqual([]);
    expect(codes(first.needsYou)).toEqual(["overlay_failed"]);
    expect(readOverlay(loadState(), piFile())).not.toBeNull();
    expect(ownedItems(loadState(), piFile())).toEqual(["skill:pr"]);
    expect(releases()).toBe(0);

    rmSync(lock);
    const second = await park();
    expect(second.changed.map((c) => c.operation)).toEqual(["release"]);
    expect(second.needsYou).toEqual([]);
    expect(flagged()).toBe(false);
    expect(read(piFile())).toBe(mine);
    expect(readOverlay(loadState(), piFile())).toBeNull();
    expect(releases()).toBe(1);
  });

  it("lets a reset that changes the file through once parked, and returns when HEAD moves", async () => {
    write(piFile(), `{}\n`);
    git(repo, "commit", "-qam", "empty");
    await render();
    expect(tryGit(repo, "reset", "-q", "--hard", "HEAD~1")).toMatch(/not uptodate/);
    const state = loadState();
    expect((await parkOverlays(state, () => true, false)).parked).toEqual([piFile()]);
    saveState(state);
    expect(tryGit(repo, "reset", "-q", "--hard", "HEAD~1")).toBeNull();
    await render();
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", skills: ["!pr"] });
    expect(flagged()).toBe(true);
  });

  it("gives a file in a worktree nested under another to the nested worktree alone", async () => {
    const nested = join(repo, ".claude/worktrees/side");
    git(repo, "worktree", "add", "-q", "-b", "side", nested);
    trust(repo, nested);
    const { state, needsYou } = await render();
    expect(needsYou).toEqual([]);
    for (const wt of [repo, nested]) {
      expect(flagged(wt)).toBe(true);
      expect(readOverlay(state, piFile(wt))?.worktree).toBe(wt);
    }
  });

  describe("preflight when the flag is gone and the repo has not moved", () => {
    const unflag = () => git(repo, "update-index", "--no-skip-worktree", "--", ".pi/settings.json");

    it("sets the flag again when the file is still what enplace wrote", async () => {
      const { state } = await render();
      unflag();
      const mine = read(piFile());
      expect(await preflightOverlays(state, () => true)).toEqual({ needsYou: [], unchanged: [] });
      expect(flagged()).toBe(true);
      expect(read(piFile())).toBe(mine);
      expect(readOverlay(state, piFile())).not.toBeNull();
    });

    it("stops owning the entries when the file was put back to the repo's version", async () => {
      const { state } = await render();
      unflag();
      write(piFile(), BASE);
      expect(await preflightOverlays(state, () => true)).toEqual({ needsYou: [], unchanged: [] });
      expect(flagged()).toBe(false);
      expect(read(piFile())).toBe(BASE);
      await settleOverlays(state, () => true);
      expect(readOverlay(state, piFile())).toBeNull();
    });

    it("lets go of a file changed by hand and says so", async () => {
      const { state } = await render();
      unflag();
      const edited = read(piFile()).replace("dark", "light");
      write(piFile(), edited);
      const report = await preflightOverlays(state, () => true);
      expect(codes(report.unchanged)).toEqual(["overlay_unflagged"]);
      expect(report.needsYou).toEqual([]);
      expect(flagged()).toBe(false);
      expect(read(piFile())).toBe(edited);
      expect(readOverlay(state, piFile())).toBeNull();
    });
  });

  it("says an upstream-parked file waits for the upstream change", async () => {
    await render();
    up.commit({ ".pi/settings.json": `{
  "theme": "dark",
  "model": "x"
}
` });
    git(repo, "fetch", "-q");
    await render();
    const note = (await inspectOverlays(loadState(), () => true)).unchanged[0]!.reason;
    expect(note).toContain("after you pull or merge the upstream change");
    expect(note).not.toContain("HEAD moves");
  });

  it("says a manually parked file comes back when HEAD moves", async () => {
    await render();
    const state = loadState();
    expect((await parkOverlays(state, () => true, false)).parked).toEqual([piFile()]);
    expect((await inspectOverlays(state, () => true)).unchanged[0]!.reason).toContain("when HEAD moves");
  });

  it("holds a manually parked file parked while a merge is stopped, and unparks when it ends", async () => {
    await render();
    const state = loadState();
    expect((await parkOverlays(state, () => true, false)).parked).toEqual([piFile()]);
    saveState(state);
    git(repo, "branch", "side");
    write(join(repo, "other.txt"), "main\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-qm", "main");
    git(repo, "checkout", "-q", "side");
    write(join(repo, "other.txt"), "side\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-qm", "side");
    git(repo, "checkout", "-q", "main");
    expect(tryGit(repo, "merge", "side")).not.toBeNull();
    await render();
    expect(readOverlay(loadState(), piFile())?.parked).toBeDefined();
    expect(flagged()).toBe(false);
    write(join(repo, "other.txt"), "both\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-qm", "merge");
    await render();
    expect(readOverlay(loadState(), piFile())?.parked).toBeUndefined();
    expect(flagged()).toBe(true);
  });

  it("journals a parked edit coming back, at the next sync and with park --undo", async () => {
    const back = () => readJournal().filter((e) => e.event === "overlay" && e.before === "parked" && e.after === "overlay").length;
    await render();
    const state = loadState();
    await parkOverlays(state, () => true, false);
    saveState(state);
    write(join(repo, "other.txt"), "x\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-qm", "local");
    await render();
    expect(back()).toBe(1);
    const again = loadState();
    await parkOverlays(again, () => true, false);
    expect((await parkOverlays(again, () => true, true)).undone).toEqual([piFile()]);
    expect(back()).toBe(2);
  });

  it("suggests only park for a hand-edited file upstream changed", async () => {
    await render();
    up.commit({ ".pi/settings.json": `{}\n` });
    git(repo, "fetch", "-q");
    const action = async () => (await inspectOverlays(loadState(), () => true)).needsYou[0]!.action;
    expect(await action()).toContain("sync --here");
    write(piFile(), read(piFile()).replace("dark", "light"));
    const edited = await action();
    expect(edited).toContain(`park ${piFile()}`);
    expect(edited).not.toContain("sync --here");
  });

  it("re-applies an upstream-parked edit when the post-merge hook runs after a merge pull", async () => {
    writeDevice();
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    await render();
    expect(flagged()).toBe(false);
    expect(tryGit(repo, "pull", "-q", "--no-rebase")).toBeNull();
    await gitHook(["merge"], repo);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", model: "x", skills: ["!pr"] });
    expect(flagged()).toBe(true);
  });

  it("re-applies a plugin overlay the upstream change parked when the post-merge hook runs", async () => {
    writeDevice();
    up.commit({ ".pi/settings.json": `{
  "packages": ["npm:foo"]
}
` });
    git(repo, "pull", "-q");
    const inv: DeviceInventory = {
      device: "t", observedAt: "", external: {},
      plugins: [{ agent: "pi", id: "npm:foo", name: "foo", marketplace: null, scope: "user", projects: [], enabled: true, installPath: null, skills: [], mcp: [] }],
    };
    const off = `${POLICY}
[plugins]
foo = { on = [{ agents = { except = ["pi"] } }, { agents = ["pi"], repos = { except = ["github.com/o/app"] } }] }
`;
    write(join(lib, "enplace.toml"), off);
    writeInventory(lib, inv);
    await render(off, repo, inv);
    up.commit({ ".pi/settings.json": `{
  "packages": ["npm:foo"],
  "model": "x"
}
` });
    git(repo, "fetch", "-q");
    await render(off, repo, inv);
    expect(flagged()).toBe(false);
    expect(tryGit(repo, "pull", "-q", "--no-rebase")).toBeNull();
    await gitHook(["merge"], repo);
    const after = JSON.parse(read(piFile()));
    expect(after.model).toBe("x");
    expect(after.packages[0]).toMatchObject({ source: "npm:foo", autoload: false });
    expect(flagged()).toBe(true);
  }, 60_000);

  describe("a tracked Pi MCP file", () => {
    const TEAM = `{
  "mcpServers": { "ctx": { "command": "team" } }
}
`;
    const MCP_POLICY = `${POLICY}
[mcp.ctx]
command = "npx"
agents = ["pi"]
repos = ["github.com/o/app"]
`;
    const mcpFile = () => join(repo, ".pi/mcp-adapter.json");
    // The order sync runs: preflight, plan and apply, settle.
    const renderMcp = async () => {
      const { policy, errors } = parsePolicy(MCP_POLICY, readdirSync(lib));
      expect(errors).toEqual([]);
      const state = loadState();
      await preflightOverlays(state, () => true);
      const plan = await planMcp(policy, device(), await renderScope(device(), repo), state);
      await applyMcp(plan.actions, state);
      await settleOverlays(state, () => true);
      saveState(state);
      return plan;
    };
    const parkUpstream = async () => {
      writeDevice();
      write(join(lib, "enplace.toml"), MCP_POLICY);
      up.commit({ ".pi/mcp-adapter.json": TEAM });
      git(repo, "pull", "-q");
      await renderMcp();
      up.commit({ ".pi/mcp-adapter.json": `{
  "mcpServers": { "ctx": { "command": "team" }, "other": { "command": "o" } }
}
` });
      git(repo, "fetch", "-q");
      return renderMcp();
    };

    it("reports a hand edit made between plan and apply as needing you, and keeps it", async () => {
      writeDevice();
      write(join(lib, "enplace.toml"), MCP_POLICY);
      up.commit({ ".pi/mcp-adapter.json": TEAM });
      git(repo, "pull", "-q");
      const { policy } = parsePolicy(MCP_POLICY, readdirSync(lib));
      const state = loadState();
      await preflightOverlays(state, () => true);
      const plan = await planMcp(policy, device(), await renderScope(device(), repo), state);
      const mine = `{\n  "mcpServers": { "ctx": { "command": "mine" } }\n}\n`;
      write(mcpFile(), mine);
      const res = await applyMcp(plan.actions, state);
      expect(codes(res.needsYou)).toEqual(["overlay_hand_edited"]);
      expect(res.outcomes).toContainEqual(expect.objectContaining({ reason_code: "overlay_hand_edited", agent: "pi", scope: "repo:github.com/o/app" }));
      expect(read(mcpFile())).toBe(mine);
      expect(git(repo, "ls-files", "-v", "--", ".pi/mcp-adapter.json").startsWith("S ")).toBe(false);
    });

    it("says an upstream-parked MCP file waits for the upstream change", async () => {
      const plan = await parkUpstream();
      expect(plan.unchanged.find((u) => u.reason_code === "overlay_parked")!.reason).toContain("until you pull or merge the upstream change");
    });

    it("re-applies an MCP edit the upstream change parked when the post-merge hook runs", async () => {
      await parkUpstream();
      expect(git(repo, "ls-files", "-v", "--", ".pi/mcp-adapter.json").startsWith("S ")).toBe(false);
      expect(tryGit(repo, "pull", "-q", "--no-rebase")).toBeNull();
      await gitHook(["merge"], repo);
      expect(JSON.parse(read(mcpFile())).mcpServers).toEqual({ ctx: { command: "npx" }, other: { command: "o" } });
      expect(git(repo, "ls-files", "-v", "--", ".pi/mcp-adapter.json").startsWith("S ")).toBe(true);
    });
  });

  describe("an overlay no planner reaches any more", () => {
    // The order sync runs, with the release rule sync passes to settle.
    const sync = async (text: string) => {
      const { policy, errors } = parsePolicy(text, readdirSync(lib));
      expect(errors).toEqual([]);
      const state = loadState();
      await preflightOverlays(state, () => true);
      const plan = await planOverrides(policy, device(), await checkoutAt(repo), state);
      await applyOverrides(plan.actions, state);
      const mcp = await planMcp(policy, device(), await renderScope(device(), repo), state);
      await applyMcp(mcp.actions, state);
      const registry = loadRegistry(policy);
      const agents = activeAgents(policy).filter((a) => registry[a]);
      const end = await settleOverlays(state, () => true, { unread: unreadOverlay(registry, agents, [await checkoutAt(repo)], process.env) });
      saveState(state);
      return { state, end };
    };

    it("takes the edits out when the worktree loses the agent's trust, and puts them back with it", async () => {
      await sync(POLICY);
      expect(flagged()).toBe(true);
      trust();
      const { state, end } = await sync(POLICY);
      expect(flagged()).toBe(false);
      expect(asIndex()).toBe(true);
      expect(readOverlay(state, piFile())).toBeNull();
      expect(codes(end.unchanged)).toEqual(["overlay_released"]);
      expect(end.unchanged[0]!.items).toEqual(["skill:pr"]);
      trust(repo);
      await sync(POLICY);
      expect(flagged()).toBe(true);
    });

    it("takes the edits out of a file only an agent that left the policy reads", async () => {
      const mine = join(repo, ".mine/mcp.json");
      up.commit({ ".mine/mcp.json": `{\n  "mcpServers": {}\n}\n` });
      git(repo, "pull", "-q");
      const withMine = `${POLICY}\n[agents.mine]\nextends = "pi"\nmcp = { file = ".mine/mcp.json" }\n\n[mcp.ctx]\ncommand = "npx"\nagents = ["mine"]\nrepos = ["github.com/o/app"]\n`;
      await sync(withMine);
      expect(JSON.parse(read(mine)).mcpServers).toEqual({ ctx: { command: "npx" } });
      const { state, end } = await sync(POLICY);
      expect(git(repo, "ls-files", "-v", "--", ".mine/mcp.json").startsWith("S ")).toBe(false);
      expect(JSON.parse(read(mine)).mcpServers).toEqual({});
      expect(readOverlay(state, mine)).toBeNull();
      expect(Object.keys(state.hashes).filter((k) => k.includes(".mine"))).toEqual([]);
      expect(end.unchanged.find((u) => u.reason_code === "overlay_released")!.reason).toContain("No agent in the policy reads");
      expect(flagged()).toBe(true);
    });

    it("reports an overlay in a checkout outside the scan and leaves it as it is", async () => {
      await render();
      const state = loadState();
      const end = await settleOverlays(state, () => false, { outside: true });
      expect(codes(end.needsYou)).toEqual(["overlay_outside_roots"]);
      expect(codes((await inspectOverlays(state, () => false)).needsYou)).toEqual(["overlay_outside_roots"]);
      expect(flagged()).toBe(true);
      expect(readOverlay(state, piFile())).not.toBeNull();
    });
  });

  it("does no render on post-merge in a worktree with no overlay", async () => {
    writeDevice();
    const other = join(home, "code/other");
    git(home, "clone", "-q", up.bare, other);
    trust(other);
    await gitHook(["merge"], other);
    expect(flagged(other)).toBe(false);
    expect(read(piFile(other))).toBe(BASE);
  });

  it("keeps one record per worktree, drops a removed one, and a new worktree gets its own", async () => {
    write(join(home, ".config/enplace/device.toml"), `device = "t"\nrepo = ${JSON.stringify(lib)}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n`);
    write(join(lib, "enplace.toml"), POLICY);
    await render();
    const wt = join(home, "code/app-wt");
    git(repo, "worktree", "add", "-q", "-b", "side", wt);
    trust(repo, wt);
    await gitHook(["0".repeat(40), git(wt, "rev-parse", "HEAD"), "1"], wt);
    expect(flagged(wt)).toBe(true);
    expect(readOverlay(loadState(), piFile(wt))).not.toBeNull();
    git(repo, "worktree", "remove", "--force", wt);
    const { state } = await render();
    expect(readOverlay(state, piFile(wt))).toBeNull();
    expect(readOverlay(state, piFile())).not.toBeNull();
  });

  it("status lists overlays and parked files and changes no flag", async () => {
    await render();
    const state = loadState();
    const listed = await inspectOverlays(state, () => true);
    expect(codes(listed.unchanged)).toEqual(["tracked_overlay"]);
    expect(listed.unchanged[0]!.items).toEqual(["skill:pr"]);
    up.commit({ ".pi/settings.json": `{}\n` });
    git(repo, "fetch", "-q");
    expect(codes((await inspectOverlays(state, () => true)).needsYou)).toEqual(["overlay_blocks_pull"]);
    expect(flagged()).toBe(true);
  });
});

describe("a file you marked skip-worktree and handed over with take-over", () => {
  const MINE = `{\n  "theme": "dark",\n  "editor": "vim"\n}\n`;
  const takeOver = async () => {
    git(repo, "update-index", "--skip-worktree", "--", ".pi/settings.json");
    write(piFile(), MINE);
    const state = loadState();
    expect(await takeOverOverlay(state, piFile())).toEqual({ kind: "taken", edits: 1 });
    saveState(state);
  };

  it("lets enplace add its entry and keeps your edit", async () => {
    await takeOver();
    const { needsYou } = await render();
    expect(needsYou).toEqual([]);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", editor: "vim", skills: ["!pr"] });
    expect(flagged()).toBe(true);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("parks for an upstream change so pull succeeds, then puts your edit and enplace's back on the new version", async () => {
    await takeOver();
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    expect(codes((await render()).unchanged)).toContain("overlay_parked");
    expect(flagged()).toBe(false);
    expect(tryGit(repo, "pull", "-q")).toBeNull();
    expect((await render()).needsYou).toEqual([]);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", model: "x", editor: "vim", skills: ["!pr"] });
    expect(flagged()).toBe(true);
  }, 60_000);

  it("keeps the file parked and says so when it is edited after the pull and before sync", async () => {
    await takeOver();
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    await render();
    expect(tryGit(repo, "pull", "-q")).toBeNull();
    const edited = `{\n  "theme": "dark",\n  "model": "git-visible"\n}\n`;
    write(piFile(), edited);
    const { needsYou } = await render();
    expect(codes(needsYou)).toEqual(["tracked_file_dirty"]);
    expect(read(piFile())).toBe(edited);
    expect(flagged()).toBe(false);
    expect(readOverlay(loadState(), piFile())?.parked).toBeDefined();
    expect(readOverlay(loadState(), piFile())?.yours).toBeDefined();
  }, 60_000);

  it("keeps the repo's value where the repo changed what you changed, and says so", async () => {
    await takeOver();
    write(piFile(), `{\n  "theme": "light",\n  "editor": "vim"\n}\n`);
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "solarized"\n}\n` });
    git(repo, "fetch", "-q");
    await render();
    git(repo, "pull", "-q");
    const { needsYou } = await render();
    expect(codes(needsYou)).toEqual(["local_edit_conflict"]);
    expect(needsYou[0]!.action).toContain("theme");
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "solarized", editor: "vim", skills: ["!pr"] });
  }, 60_000);

  it("tells you to sync, not park, when a taken-over file changed upstream", async () => {
    await takeOver();
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    const { needsYou } = await inspectOverlays(loadState(), () => true);
    const blocks = needsYou.find((n) => n.reason_code === "overlay_blocks_pull");
    expect(blocks?.action).toContain("sync --here");
    expect(blocks?.action).not.toContain("park");
  }, 60_000);

  it("keeps the repo's new value when the index moves under a flagged file", async () => {
    await takeOver();
    await render();
    write(piFile(), JSON.stringify({ ...JSON.parse(read(piFile())), font: "mono" }, null, 2) + "\n");
    const moved = join(home, "moved.json");
    write(moved, `{\n  "theme": "light"\n}\n`);
    const blob = git(repo, "hash-object", "-w", moved);
    git(repo, "update-index", "--cacheinfo", `100644,${blob},.pi/settings.json`);
    git(repo, "update-index", "--skip-worktree", "--", ".pi/settings.json");
    expect(flagged()).toBe(true);
    expect((await render()).needsYou).toEqual([]);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "light", editor: "vim", font: "mono", skills: ["!pr"] });
  }, 60_000);

  it("takes a hand edit after enplace's write as yours, and keeps it through a pull", async () => {
    await takeOver();
    await render();
    write(piFile(), JSON.stringify({ ...JSON.parse(read(piFile())), font: "mono" }, null, 2) + "\n");
    expect(codes((await render()).needsYou)).toEqual([]);
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    await render();
    git(repo, "pull", "-q");
    await render();
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", model: "x", editor: "vim", font: "mono", skills: ["!pr"] });
  }, 60_000);

  it("keeps your own skills entry beside enplace's through a hand edit and a pull", async () => {
    git(repo, "update-index", "--skip-worktree", "--", ".pi/settings.json");
    write(piFile(), `{\n  "theme": "dark",\n  "skills": ["!mine"]\n}\n`);
    const state = loadState();
    expect((await takeOverOverlay(state, piFile())).kind).toBe("taken");
    saveState(state);
    await render();
    expect(JSON.parse(read(piFile())).skills.sort()).toEqual(["!mine", "!pr"]);
    write(piFile(), JSON.stringify({ ...JSON.parse(read(piFile())), font: "mono" }, null, 2) + "\n");
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    await render();
    git(repo, "pull", "-q");
    await render();
    const now = JSON.parse(read(piFile()));
    expect(now.skills.sort()).toEqual(["!mine", "!pr"]);
    expect(now).toMatchObject({ model: "x", font: "mono" });
  }, 60_000);

  it("keeps a list of yours in its order through a hand edit, a pull and hand-back", async () => {
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "args": ["--port", "1", "--host", "1"]\n}\n` });
    git(repo, "pull", "-q");
    git(repo, "update-index", "--skip-worktree", "--", ".pi/settings.json");
    write(piFile(), `{\n  "theme": "dark",\n  "args": ["--port", "1", "--host", "2"]\n}\n`);
    const state = loadState();
    expect((await takeOverOverlay(state, piFile())).kind).toBe("taken");
    saveState(state);
    await render();
    write(piFile(), JSON.stringify({ ...JSON.parse(read(piFile())), font: "mono" }, null, 2) + "\n");
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x",\n  "args": ["--port", "1", "--host", "1"]\n}\n` });
    git(repo, "fetch", "-q");
    await render();
    git(repo, "pull", "-q");
    await render();
    const after = loadState();
    expect(await handBack(after, piFile())).toEqual([]);
    saveState(after);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", model: "x", args: ["--port", "1", "--host", "2"], font: "mono" });
  }, 90_000);

  it("keeps the file taken over and your edit when the policy stops needing enplace's entry", async () => {
    await takeOver();
    await render();
    const { state } = await render("");
    expect(read(piFile())).toBe(MINE);
    expect(flagged()).toBe(true);
    expect(readOverlay(state, piFile())?.yours).toBeDefined();
  });

  it("hands the file back as the repo's version with your edit, still flagged", async () => {
    await takeOver();
    await render();
    const state = loadState();
    expect(await handBack(state, piFile())).toEqual([]);
    saveState(state);
    expect(read(piFile())).toBe(MINE);
    expect(flagged()).toBe(true);
    expect(readOverlay(state, piFile())).toBeNull();
    expect(codes((await render()).needsYou)).toEqual(["skip_worktree_foreign"]);
  });

  it("keeps a hand edit made between the preflight and enplace's write", async () => {
    await takeOver();
    await render();
    const state = loadState();
    await preflightOverlays(state, () => true);
    write(piFile(), `{\n  "theme": "dark",\n  "editor": "vim",\n  "extra": 2\n}\n`);
    const gate = { worktree: repo, rel: ".pi/settings.json", base: git(repo, "rev-parse", ":.pi/settings.json") };
    await editFile(piFile(), (cur) => JSON.stringify({ ...JSON.parse(cur!), skills: ["!pr"] }, null, 2) + "\n", { overlay: overlayWriter(state, piFile(), gate) });
    saveState(state);
    await render();
    const after = loadState();
    expect(await handBack(after, piFile())).toEqual([]);
    saveState(after);
    expect(JSON.parse(read(piFile()))).toEqual({ theme: "dark", editor: "vim", extra: 2 });
  }, 60_000);

  it("reports the conflict when a hand-back follows a pull that changed the value you edited", async () => {
    await takeOver();
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "editor": "emacs"\n}\n` });
    git(repo, "fetch", "-q");
    expect(codes((await render()).unchanged)).toContain("overlay_parked");
    expect(tryGit(repo, "pull", "-q")).toBeNull();
    const state = loadState();
    const conflicts = await handBack(state, piFile());
    saveState(state);
    expect(conflicts).toHaveLength(1);
    expect(JSON.parse(read(piFile())).editor).toBe("emacs");
  }, 60_000);

  const parkUpstream = async () => {
    await takeOver();
    await render();
    up.commit({ ".pi/settings.json": `{\n  "theme": "dark",\n  "model": "x"\n}\n` });
    git(repo, "fetch", "-q");
    expect(codes((await render()).unchanged)).toContain("overlay_parked");
  };

  it("keeps your edit when you hand the file back while it is parked for an upstream change", async () => {
    await parkUpstream();
    const state = loadState();
    expect(await handBack(state, piFile())).toEqual([]);
    saveState(state);
    expect(read(piFile())).toBe(MINE);
  }, 60_000);

  it("keeps your edit when you undo the park of an upstream-parked file and sync", async () => {
    await parkUpstream();
    const state = loadState();
    await parkOverlays(state, () => true, true);
    saveState(state);
    const { unchanged } = await render();
    expect(codes(unchanged)).not.toContain("overlay_unflagged");
    expect(readOverlay(loadState(), piFile())?.yours?.edits).toHaveLength(1);
  }, 60_000);

  it("keeps a hand edit made while the file is manually parked when HEAD moves", async () => {
    await takeOver();
    await render();
    const state = loadState();
    expect((await parkOverlays(state, () => true, false)).parked).toEqual([piFile()]);
    saveState(state);
    write(piFile(), JSON.stringify({ ...JSON.parse(read(piFile())), font: "mono" }, null, 2) + "\n");
    git(repo, "commit", "--allow-empty", "-qm", "local");
    await render();
    expect(JSON.parse(read(piFile()))).toMatchObject({ editor: "vim", font: "mono" });
  }, 60_000);

  describe("MCP files", () => {
    const MCP_POLICY = (agent: string) => `${POLICY}
${agent === "helper" ? '[agents.helper]\nextends = "generic"\n' : ""}
[mcp.ctx]
command = "npx"
agents = ["${agent}"]
repos = ["github.com/o/app"]
`;
    const renderMcp = async (agent: string) => {
      const { policy, errors } = parsePolicy(MCP_POLICY(agent), readdirSync(lib));
      expect(errors).toEqual([]);
      const state = loadState();
      await preflightOverlays(state, () => true);
      const plan = await planMcp(policy, device(), await renderScope(device(), repo), state);
      await applyMcp(plan.actions, state);
      await settleOverlays(state, () => true);
      saveState(state);
      return plan;
    };
    const takeOverFile = async (rel: string, mine: string) => {
      git(repo, "update-index", "--skip-worktree", "--", rel);
      write(join(repo, rel), mine);
      const state = loadState();
      expect((await takeOverOverlay(state, join(repo, rel))).kind).toBe("taken");
      saveState(state);
    };
    const flaggedAt = (rel: string) => git(repo, "ls-files", "-v", "--", rel).startsWith("S ");

    it("keeps your server in a tracked .mcp.json beside enplace's, and hands back without enplace's", async () => {
      up.commit({ ".mcp.json": JSON.stringify({ mcpServers: { team: { command: "team" } } }, null, 2) + "\n" });
      git(repo, "pull", "-q");
      await takeOverFile(".mcp.json", JSON.stringify({ mcpServers: { team: { command: "team" }, mine: { command: "mine" } } }, null, 2) + "\n");
      await renderMcp("helper");
      const file = join(repo, ".mcp.json");
      expect(Object.keys(JSON.parse(read(file)).mcpServers).sort()).toEqual(["ctx", "mine", "team"]);
      const state = loadState();
      expect(await handBack(state, file)).toEqual([]);
      saveState(state);
      expect(JSON.parse(read(file)).mcpServers).toEqual({ team: { command: "team" }, mine: { command: "mine" } });
      expect(flaggedAt(".mcp.json")).toBe(true);
      expect(readOverlay(state, file)).toBeNull();
    }, 60_000);

    it("keeps your table and top-level key in a tracked Codex config beside enplace's region, and hands back without it", async () => {
      up.commit({ ".codex/config.toml": `[mcp_servers.team]\ncommand = "team"\n` });
      git(repo, "pull", "-q");
      const mine = `model = "mine"\n\n[mcp_servers.team]\ncommand = "team"\n\n[profiles.mine]\nx = 1\n`;
      write(join(home, ".codex/config.toml"), `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`);
      await takeOverFile(".codex/config.toml", mine);
      await renderMcp("codex");
      const file = join(repo, ".codex/config.toml");
      expect(read(file)).toContain("mcp_servers.ctx");
      expect(read(file)).toContain('model = "mine"');
      expect(read(file)).toContain("[profiles.mine]");
      const state = loadState();
      expect(await handBack(state, file)).toEqual([]);
      saveState(state);
      expect(read(file)).toBe(mine);
      expect(flaggedAt(".codex/config.toml")).toBe(true);
    }, 60_000);
  });

  describe("an MCP file whose record is lost", () => {
    const servers = (agent: string, names: string[]) => `${POLICY}
${agent === "helper" ? '[agents.helper]\nextends = "generic"\n' : ""}
${names.map((n) => `[mcp.${n}]\ncommand = "npx"\nagents = ["${agent}"]\nrepos = ["github.com/o/app"]\n`).join("\n")}`;
    const renderMcp = async (text: string) => {
      const { policy, errors } = parsePolicy(text, readdirSync(lib));
      expect(errors).toEqual([]);
      const state = loadState();
      const pre = await preflightOverlays(state, () => true, { worktrees: [repo], exact: async () => new Set() });
      const plan = await planMcp(policy, device(), await renderScope(device(), repo), state);
      const res = await applyMcp(plan.actions, state);
      await settleOverlays(state, () => true);
      saveState(state);
      return { needs: codes([...pre.needsYou, ...plan.needsYou, ...res.needsYou]), notes: codes(pre.unchanged) };
    };
    const trustCodex = () => write(join(home, ".codex/config.toml"), `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`);

    it.each([
      [".mcp.json", "helper", JSON.stringify({ mcpServers: { team: { command: "team" } } }, null, 2) + "\n", (t: string) => Object.keys(JSON.parse(t).mcpServers)],
      [".codex/config.toml", "codex", `[mcp_servers.team]\ncommand = "team"\n`, (t: string) => [...t.matchAll(/^\[mcp_servers\.(\w+)\]/gm)].map((m) => m[1]!)],
    ])("recovers a tracked %s and keeps every server in it, also one the policy now adds", async (rel, agent, team, names) => {
      trustCodex();
      up.commit({ [rel]: team });
      git(repo, "pull", "-q");
      const file = join(repo, rel);
      await renderMcp(servers(agent, ["ctx"]));
      loseRecord(file);
      expect(await renderMcp(servers(agent, ["ctx"]))).toEqual({ needs: [], notes: ["overlay_recovered"] });
      expect(names(read(file)).sort()).toEqual(["ctx", "team"]);
      expect(await renderMcp(servers(agent, ["ctx", "more"]))).toEqual({ needs: [], notes: [] });
      expect(names(read(file)).sort()).toEqual(["ctx", "more", "team"]);
      expect(git(repo, "status", "--porcelain")).toBe("");
    }, 60_000);

    it("recovers a Codex file whose region also turns a server off, and it stays valid", async () => {
      trustCodex();
      up.commit({ ".codex/config.toml": `[mcp_servers.team]\ncommand = "team"\n` });
      git(repo, "pull", "-q");
      const file = join(repo, ".codex/config.toml");
      const text = `${servers("codex", ["ctx"])}\n[mcp.away]\ncommand = "a"\nagents = ["codex"]\nrepos = { except = ["github.com/o/app"] }\n`;
      await renderMcp(text);
      expect(read(file)).toContain("enabled = false");
      loseRecord(file);
      expect(await renderMcp(text)).toEqual({ needs: [], notes: ["overlay_recovered"] });
      expect(await renderMcp(text)).toEqual({ needs: [], notes: [] });
      expect(read(file)).toContain("[mcp_servers.ctx]");
      expect(read(file).match(/\[mcp_servers\.away\]/g)).toHaveLength(1);
    }, 60_000);

    it("keeps an edit you made inside the Codex region", async () => {
      trustCodex();
      up.commit({ ".codex/config.toml": `[mcp_servers.team]\ncommand = "team"\n` });
      git(repo, "pull", "-q");
      const file = join(repo, ".codex/config.toml");
      await renderMcp(servers("codex", ["ctx"]));
      loseRecord(file);
      write(file, read(file).replace('command = "npx"', 'command = "mine"'));
      await renderMcp(servers("codex", ["ctx"]));
      expect(read(file)).toContain('command = "mine"');
    }, 60_000);
  });

  it("refuses a file you did not mark skip-worktree", async () => {
    const res = await takeOverOverlay(loadState(), piFile());
    expect(res.kind === "refused" && res.needsYou.reason_code).toBe("takeover_not_flagged");
  });
});

describe("editFile with an overlay", () => {
  it("refuses to delete a tracked file", async () => {
    const state = loadState();
    const write = overlayWriter(state, piFile(), { worktree: repo, rel: ".pi/settings.json", base: "x" });
    await expect(editFile(piFile(), () => null, { overlay: write })).rejects.toThrow();
    expect(read(piFile())).toBe(BASE);
  });

  it("writes nothing when git's index is locked", async () => {
    writeFileSync(join(repo, ".git/index.lock"), "");
    const state = loadState();
    const write = overlayWriter(state, piFile(), { worktree: repo, rel: ".pi/settings.json", base: git(repo, "rev-parse", ":.pi/settings.json") });
    await expect(editFile(piFile(), () => "{}\n", { overlay: write })).rejects.toBeInstanceOf(OverlayBusyError);
    expect(read(piFile())).toBe(BASE);
    expect(readOverlay(state, piFile())).toBeNull();
    expect(readdirSync(join(repo, ".pi"))).toEqual(["settings.json"]);
  });

  it("does not refuse a file enplace wrote whose bytes are not valid UTF-8", async () => {
    const state = loadState();
    const raw = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a]);
    writeFileSync(piFile(), raw);
    state.keys[`overlay:${piFile()}`] = JSON.stringify({ worktree: repo, rel: ".pi/settings.json", base: "x", wrote: createHash("sha256").update(raw).digest("hex") });
    const write = overlayWriter(state, piFile(), { worktree: repo, rel: ".pi/settings.json", base: "x" });
    await expect(editFile(piFile(), () => "{}\n", { overlay: write })).resolves.toBe(true);
    expect(read(piFile())).toBe("{}\n");
  });

  it("refuses a hand edit made after the gate checked the file", async () => {
    const state = loadState();
    const gate = await overlayGate(repo, piFile(), state);
    if (gate.kind !== "overlay") throw new Error(`expected an overlay gate, got ${gate.kind}`);
    const mine = `{\n  "theme": "light"\n}\n`;
    write(piFile(), mine);
    const edit = editFile(piFile(), (cur) => cur!.replace("}", `, "skills": ["!pr"]}`), { overlay: overlayWriter(state, piFile(), gate) });
    await expect(edit).rejects.toBeInstanceOf(OverlayHandEditedError);
    expect(read(piFile())).toBe(mine);
    expect(flagged()).toBe(false);
    expect(readOverlay(state, piFile())).toBeNull();
    expect(readdirSync(join(repo, ".pi"))).toEqual(["settings.json"]);
  });

  it("tells a first-time hand edit to commit or discard it, since park has no record to act on", async () => {
    const state = loadState();
    const gate = await overlayGate(repo, piFile(), state);
    if (gate.kind !== "overlay") throw new Error(`expected an overlay gate, got ${gate.kind}`);
    write(piFile(), `{\n  "theme": "light"\n}\n`);
    const err = await editFile(piFile(), () => "{}\n", { overlay: overlayWriter(state, piFile(), gate) }).catch((e) => e);
    expect(err).toBeInstanceOf(OverlayHandEditedError);
    expect(err.message).toContain("Commit or discard the change, then sync again.");
    expect(err.message).not.toContain("park");
  });

  it("tells a hand edit over an existing overlay to commit, discard or park it", async () => {
    const state = loadState();
    const wrote = createHash("sha256").update("old\n").digest("hex");
    state.keys[`overlay:${piFile()}`] = JSON.stringify({ worktree: repo, rel: ".pi/settings.json", base: "x", wrote });
    write(piFile(), `{\n  "theme": "light"\n}\n`);
    const write2 = overlayWriter(state, piFile(), { worktree: repo, rel: ".pi/settings.json", base: "x" });
    const err = await editFile(piFile(), () => "{}\n", { overlay: write2 }).catch((e) => e);
    expect(err).toBeInstanceOf(OverlayHandEditedError);
    expect(err.message).toContain("park");
  });

  it("does not claim where git's version came from when the file matches the index", async () => {
    const state = loadState();
    const gate = await overlayGate(repo, piFile(), state);
    if (gate.kind !== "overlay") throw new Error(`expected an overlay gate, got ${gate.kind}`);
    write(piFile(), `{\n  "theme": "light"\n}\n`);
    git(repo, "add", "--", ".pi/settings.json");
    const err = await editFile(piFile(), () => "{}\n", { overlay: overlayWriter(state, piFile(), gate) }).catch((e) => e);
    expect(err).toBeInstanceOf(OverlayHandEditedError);
    expect(err.message).toContain("now matches git's version, which changed while");
    expect(err.message).not.toContain("from the repo");
    expect(flagged()).toBe(false);
  });

  it("reports a file deleted between plan and apply as needing you, with no flag set", async () => {
    const { policy } = parsePolicy(POLICY, readdirSync(lib));
    const state = loadState();
    const plan = await planOverrides(policy, device(), await checkoutAt(repo), state);
    rmSync(piFile());
    const res = await applyOverrides(plan.actions, state);
    expect(codes(res.needsYou)).toEqual(["overlay_hand_edited"]);
    expect(res.outcomes).toContainEqual(expect.objectContaining({ reason_code: "overlay_hand_edited", agent: "pi", scope: "repo:github.com/o/app" }));
    expect(flagged()).toBe(false);
    expect(readOverlay(state, piFile())).toBeNull();
  });

  it("reports a hand edit made between plan and apply as needing you, and keeps it", async () => {
    const { policy } = parsePolicy(POLICY, readdirSync(lib));
    const state = loadState();
    const plan = await planOverrides(policy, device(), await checkoutAt(repo), state);
    const mine = `{\n  "theme": "light"\n}\n`;
    write(piFile(), mine);
    const res = await applyOverrides(plan.actions, state);
    expect(codes(res.needsYou)).toEqual(["overlay_hand_edited"]);
    expect(res.outcomes).toContainEqual(expect.objectContaining({ reason_code: "overlay_hand_edited", agent: "pi", scope: "repo:github.com/o/app" }));
    expect(read(piFile())).toBe(mine);
    expect(flagged()).toBe(false);
    expect(readOverlay(state, piFile())).toBeNull();
  });
});
