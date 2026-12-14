import { realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { run } from "../src/cli.js";
import { setupCli } from "./helpers/cli-fixture.js";

it("explain names the library folder that holds a library skill", async () => {
  const fx = setupCli();
  try {
    const out = (await run(["explain", "skill:pr", "--agent", "claude"], fx.deps)).stdout;
    const clone = realpathSync(join(fx.home, "skills"));
    expect(out).toContain(`Its files are in ${join(clone, "pr")}`);
  } finally {
    fx.restore();
  }
});
