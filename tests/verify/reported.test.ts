import { describe, expect, it } from "vitest";
import { OUTSIDE_SCOPE, UNDISCOVERED_SCOPE } from "../../src/output.js";
import { reportsOf, type Cell } from "../../verify/delivery/reported.js";

// A note about places sync does not render must not excuse a mismatch in a checkout it does render.
describe("a reach note scoped to places sync does not render", () => {
  const note = (scope: string) => ({ needsYou: [], unchanged: [{ reason_code: "reach_gap", items: ["skill:x"], agent: "pi", scope }] });
  const cell = (repo: string | null, discovered: boolean): Cell => ({ agent: "pi", repo, discovered, kind: "skills" });

  it.each([
    [OUTSIDE_SCOPE, cell("github.com/o/a", true), false],
    [OUTSIDE_SCOPE, cell(null, false), true],
    [OUTSIDE_SCOPE, cell("github.com/o/z", false), true],
    [UNDISCOVERED_SCOPE, cell("github.com/o/a", true), false],
    [UNDISCOVERED_SCOPE, cell(null, false), false],
    [UNDISCOVERED_SCOPE, cell("github.com/o/z", false), true],
  ])("%s note, repo %s: covers it %s", (scope, c, covers) => {
    expect(reportsOf(note(scope), "x", false, c).length > 0).toBe(covers);
  });
});
