import { describe, expect, it } from "vitest";
import { mergeExclude } from "../src/gitexclude.js";

const M = "enplace";
const BEGIN = `# ${M} managed begin\n`;
const END = `# ${M} managed end\n`;

describe("mergeExclude", () => {
  it("keeps user lines byte-for-byte and replaces only the marked block", () => {
    const user = "# mine\r\n/build/\r\n";
    const first = mergeExclude(user, ["/.pi/skills/a"], M);
    expect(first.startsWith(user)).toBe(true);
    expect(first).toContain(`${BEGIN}/.pi/skills/a\n${END}`);

    const withTail = first + "/after\n";
    const second = mergeExclude(withTail, ["/.pi/skills/b", "/.pi/skills/a"], M);
    expect(second).toBe(`${user}${BEGIN}/.pi/skills/a\n/.pi/skills/b\n${END}/after\n`);
  });

  it("is idempotent", () => {
    const once = mergeExclude("x\n", ["/a", "/b"], M);
    expect(mergeExclude(once, ["/b", "/a"], M)).toBe(once);
  });

  it.each([
    ["", ""],
    ["# user bytes without newline", "# user bytes without newline"],
    ["# local\r\n/build/\r\n", "# local\r\n/build/\r\n"],
  ])("removes the block and restores %j", (original, expected) => {
    const added = mergeExclude(original, ["/a"], M);
    expect(mergeExclude(added, [], M)).toBe(expected);
  });

  it("replaces a CRLF block in place without adding a second one", () => {
    const crlf = "# mine\r\n# enplace managed begin\r\n/a\r\n# enplace managed end\r\n/after\r\n";
    expect(mergeExclude(crlf, ["/b"], M)).toBe(
      "# mine\r\n# enplace managed begin\r\n/b\r\n# enplace managed end\r\n/after\r\n",
    );
    expect(mergeExclude(crlf, [], M)).toBe("# mine\r\n/after\r\n");
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("merges a block whose end marker has no trailing newline (%s)", (_name, eol) => {
    const trimmed = `# mine${eol}/build/${eol}# enplace managed begin${eol}/a${eol}# enplace managed end`;
    const merged = mergeExclude(trimmed, ["/b"], M);
    expect(merged).toBe(`# mine${eol}/build/${eol}# enplace managed begin${eol}/b${eol}# enplace managed end${eol}`);
    expect(mergeExclude(merged, ["/b"], M)).toBe(merged);
    expect(mergeExclude(trimmed, [], M)).toBe(`# mine${eol}/build/${eol}`);
  });

  it("leaves content alone when there is no block and nothing to add", () => {
    expect(mergeExclude("x", [], M)).toBe("x");
  });

  it("throws on a malformed block", () => {
    expect(() => mergeExclude(BEGIN + "/a\n", ["/b"], M)).toThrow(/malformed/);
  });
});
