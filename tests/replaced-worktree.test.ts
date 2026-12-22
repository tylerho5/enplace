import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { gitHook } from "../src/hooks/git.js";
import { loadState, saveState } from "../src/state.js";
import { setupCli, type Fixture } from "./helpers/cli-fixture.js";
import { git } from "./helpers/git.js";

let fx: Fixture;
afterEach(() => fx?.restore());

const BILLING = "github.com/acme/billing-worker";
const POLICY = `[skills]
pr = { repos = { except = ["${BILLING}"] } }
[mcp.notes]
command = "notes"
agents = ["pi"]
repos = ["${BILLING}"]
`;
const sync = async () => {
  const out = JSON.parse((await run(["sync", "--json"], fx.deps)).stdout) as { needs_you: { reason_code: string }[] };
  // Pi asks once to approve each new project server, whatever the worktree's history.
  return out.needs_you.map((n) => n.reason_code).filter((c) => c !== "pi_approval");
};
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);

async function setup() {
  fx = setupCli(POLICY);
  const trust = join(fx.home, ".pi/agent/trust.json");
  mkdirSync(dirname(trust), { recursive: true });
  writeFileSync(trust, JSON.stringify({ [fx.home]: true, [fx.billing]: true }));
  git(fx.billing, "commit", "-q", "--allow-empty", "-m", "init");
  const wt = join(fx.billing, ".claude/worktrees/review");
  const add = () => git(fx.billing, "worktree", "add", "-q", "--detach", wt);
  add();
  expect(await sync()).toEqual([]);
  const files = [join(wt, ".claude/settings.local.json"), join(wt, ".pi/mcp-adapter.json")];
  const wrote = files.map(read);
  expect(wrote).not.toContain(null);
  const replace = () => {
    git(fx.billing, "worktree", "remove", "--force", wt);
    add();
    expect(files.map(read)).toEqual([null, null]);
  };
  return { wt, files, wrote, replace };
}

const forgetIds = () => {
  const state = loadState();
  for (const k of Object.keys(state.keys)) if (k.startsWith("worktree:")) delete state.keys[k];
  saveState(state);
};

describe("a worktree created where another was removed", () => {
  it.each([
    ["seen by an earlier sync", () => {}],
    ["recorded before worktrees were identified", forgetIds],
  ])("gets its files, when the old one was %s", async (_label, before) => {
    const { files, wrote, replace } = await setup();
    before();
    replace();
    expect(await sync()).toEqual([]);
    expect(files.map(read)).toEqual(wrote);
  }, 180_000);

  it("gets its files from the post-checkout hook", async () => {
    const { wt, files, wrote, replace } = await setup();
    replace();
    await gitHook(["0".repeat(40), git(wt, "rev-parse", "HEAD"), "1"], wt);
    expect(files.map(read)).toEqual(wrote);
    expect(await sync()).toEqual([]);
  }, 180_000);

  it("still treats a file deleted from the same worktree as your change", async () => {
    const { files } = await setup();
    const settings = files[0]!;
    rmSync(settings);
    expect(await sync()).toEqual(["hand_edited"]);
    expect(read(settings)).toBeNull();
  }, 180_000);
});
