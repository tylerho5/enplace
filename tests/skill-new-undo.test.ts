import * as fs from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../src/cli.js";
import { setupCli, type Fixture } from "./helpers/cli-fixture.js";

// Another program creates the folder between enplace's existence check and its mkdir.
const race = vi.hoisted(() => ({ dir: "", failPolicyWrite: false, onSkillWrite: undefined as (() => void) | undefined }));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof fs>();
  const mkdirSync = ((path: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    if (race.dir && String(path) === race.dir) {
      real.mkdirSync(race.dir);
      real.writeFileSync(join(race.dir, "notes.md"), "theirs\n");
    }
    return real.mkdirSync(path, opts);
  }) as typeof fs.mkdirSync;
  // The policy file is written through a temp file, so failing that write fails the policy write.
  const writeFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (race.failPolicyWrite && String(path).includes("enplace.toml")) throw new Error("disk full");
    if (String(path).endsWith("SKILL.md")) race.onSkillWrite?.();
    return (real.writeFileSync as (...a: unknown[]) => void)(path, ...rest);
  }) as typeof fs.writeFileSync;
  return { ...real, default: { ...real, mkdirSync, writeFileSync }, mkdirSync, writeFileSync };
});

let fx: Fixture;
beforeEach(() => {
  fx = setupCli();
});
afterEach(() => {
  race.dir = "";
  race.failPolicyWrite = false;
  race.onSkillWrite = undefined;
  fx.restore();
});

it("leaves a folder it did not create when skill new fails", async () => {
  race.dir = join(fx.clone, "release-checklist");
  const r = await run(["new", "release-checklist", "--json"], fx.deps);
  expect(r.code).not.toBe(0);
  expect(existsSync(join(race.dir, "notes.md"))).toBe(true);
  expect(readFileSync(join(race.dir, "notes.md"), "utf8")).toBe("theirs\n");
}, 60_000);

it("removes the folder skill new created when the policy write fails", async () => {
  const dir = join(fx.clone, "release-checklist");
  race.failPolicyWrite = true;
  const r = await run(["new", "release-checklist", "--json"], fx.deps);
  expect(r.code).not.toBe(0);
  expect(existsSync(dir)).toBe(false);
}, 60_000);

it("keeps a policy edit made before the policy write and removes the folder it created", async () => {
  const dir = join(fx.clone, "release-checklist");
  let edited = "";
  race.onSkillWrite = () => {
    race.onSkillWrite = undefined;
    edited = `${fx.policy()}# hand edit\n`;
    fs.writeFileSync(join(fx.clone, "enplace.toml"), edited);
  };
  const r = await run(["new", "release-checklist", "--json"], fx.deps);
  expect(r.code).not.toBe(0);
  expect(fx.policy()).toBe(edited);
  expect(existsSync(dir)).toBe(false);
}, 60_000);
