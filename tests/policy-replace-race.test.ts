import { appendFileSync, existsSync, renameSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.js";
import { adopt } from "../src/intake.js";
import { sync } from "../src/sync.js";
import { BASE_POLICY, setupCli, writeSkill, type Fixture } from "./helpers/cli-fixture.js";

const race = vi.hoisted(() => ({ editDuringFirstReplace: undefined as (() => void) | undefined }));

vi.mock("../src/fsedit.js", async (load) => {
  const real = await load<typeof import("../src/fsedit.js")>();
  const failFirstPolicyReplace = (to: string) => {
    let pending = to.endsWith("enplace.toml") ? race.editDuringFirstReplace : undefined;
    if (!pending) return null;
    race.editDuringFirstReplace = undefined;
    return () => {
      const edit = pending;
      pending = undefined;
      if (!edit) return;
      edit();
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
  };
  return {
    ...real,
    replaceFile: (from: string, to: string, opts = {}) => {
      const fail = failFirstPolicyReplace(to);
      return real.replaceFile(from, to, fail ? { ...opts, platform: "win32", rename: async (a, b) => { fail(); await rename(a, b); } } : opts);
    },
    replaceFileSync: (from: string, to: string, opts = {}) => {
      const fail = failFirstPolicyReplace(to);
      return real.replaceFileSync(from, to, fail ? { ...opts, platform: "win32", renameSync: (a, b) => { fail(); renameSync(a, b); } } : opts);
    },
  };
});

let fx: Fixture;
let edited: string;
beforeEach(() => {
  fx = setupCli(`${BASE_POLICY}# 4 \u00b7 External\n`);
  edited = "";
  race.editDuringFirstReplace = () => {
    appendFileSync(join(fx.clone, "enplace.toml"), "# hand edit\n");
    edited = fx.policy();
  };
});
afterEach(() => {
  race.editDuringFirstReplace = undefined;
  fx.restore();
});

function userSkill(name: string) {
  const root = join(fx.home, ".claude/skills");
  writeSkill(root, name);
  return join(root, name);
}

const reasons = (stdout: string) => (JSON.parse(stdout).needs_you as { reason_code: string }[]).map((n) => n.reason_code);

describe("a policy edit that lands while a locked policy write waits to retry", () => {
  it("is kept by adopt, which puts the skill back", async () => {
    const path = userSkill("alpha-skill");
    const original = fx.policy();
    const r = await adopt({ kind: "adopt", name: "alpha-skill", path, agents: [] }, fx.clone, original, {
      settle: false, linkBack: false, beforeWrite: () => fx.policy() !== original,
    });

    expect(edited).not.toBe("");
    expect(fx.policy()).toBe(edited);
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["policy_changed_during_sync"]);
    expect(existsSync(join(path, "SKILL.md"))).toBe(true);
    expect(existsSync(join(fx.clone, "alpha-skill"))).toBe(false);
  }, 60_000);

  it("is kept by sync, which skips rendering", async () => {
    const r = await sync({ scope: "all", quiet: false }, fx.deps);

    expect(edited).not.toBe("");
    expect(fx.policy()).toBe(edited);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("policy_changed_during_sync");
    expect(r.stages.render).toBe("not_run");
  }, 180_000);

  it("is kept by a command, which undoes what it created", async () => {
    const r = await run(["new", "release-checklist", "--json"], fx.deps);

    expect(edited).not.toBe("");
    expect(fx.policy()).toBe(edited);
    expect(reasons(r.stdout)).toContain("policy_changed");
    expect(existsSync(join(fx.clone, "release-checklist"))).toBe(false);
  }, 60_000);

  it("is kept by the adopt command", async () => {
    const path = userSkill("alpha-skill");
    const r = await run(["adopt", path, "--json"], fx.deps);

    expect(edited).not.toBe("");
    expect(fx.policy()).toBe(edited);
    expect(reasons(r.stdout)).toContain("policy_changed_during_sync");
    expect(existsSync(join(path, "SKILL.md"))).toBe(true);
    expect(existsSync(join(fx.clone, "alpha-skill"))).toBe(false);
  }, 60_000);
});
