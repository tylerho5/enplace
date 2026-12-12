import * as fs from "node:fs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../src/cli.js";
import { setupCli, type Fixture } from "./helpers/cli-fixture.js";

// Another program creates the folder between enplace's existence check and its mkdir.
const race = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:fs", async (load) => {
  const real = await load<typeof fs>();
  const mkdirSync = ((path: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
    if (race.dir && String(path) === race.dir) {
      real.mkdirSync(race.dir);
      real.writeFileSync(join(race.dir, "notes.md"), "theirs\n");
    }
    return real.mkdirSync(path, opts);
  }) as typeof fs.mkdirSync;
  return { ...real, default: { ...real, mkdirSync }, mkdirSync };
});

let fx: Fixture;
beforeEach(() => {
  fx = setupCli();
});
afterEach(() => {
  race.dir = "";
  fx.restore();
});

it("leaves a folder it did not create when skill new fails", async () => {
  race.dir = join(fx.clone, "release-checklist");
  const r = await run(["new", "release-checklist", "--json"], fx.deps);
  expect(r.code).not.toBe(0);
  expect(existsSync(join(race.dir, "notes.md"))).toBe(true);
  expect(readFileSync(join(race.dir, "notes.md"), "utf8")).toBe("theirs\n");
}, 60_000);
