import { describe, expect, it } from "vitest";
import { setMember, setPath } from "../src/jsonedit.js";

// Readers use JSON.parse, which keeps the last of a duplicated key, so each test asserts on the parsed result.
describe("duplicate keys", () => {
  it("setMember changes the member readers see", () => {
    const out = setMember('{"a":1,"a":2}', "a", 3);
    expect(JSON.parse(out)).toEqual({ a: 3 });
  });

  it("setPath changes a nested member under a duplicated parent and a duplicated leaf", () => {
    const text = '{"p":{"x":1},"p":{"k":1,"k":2,"other":true}}';
    const out = setPath(text, ["p", "k"], 9);
    expect(JSON.parse(out)).toEqual({ p: { k: 9, other: true } });
  });

  it("setPath descends into the last duplicate of a parent", () => {
    const out = setPath('{"p":{"k":1},"p":{"k":2}}', ["p", "k"], 3);
    expect(JSON.parse(out)).toEqual({ p: { k: 3 } });
  });

  it("removing a duplicated key removes it for readers", () => {
    const out = setMember('{"a":1,"b":0,"a":2}', "a", undefined);
    expect(JSON.parse(out)).toEqual({ b: 0 });
  });

  it("removing a nested duplicated key removes it for readers", () => {
    const out = setPath('{"p":{"k":1,"k":2,"z":1}}', ["p", "k"], undefined);
    expect(JSON.parse(out)).toEqual({ p: { z: 1 } });
  });

  it("leaves text without duplicates byte-identical outside the edit", () => {
    expect(setMember('{ "a": 1, "b": 2 }', "b", 3)).toBe('{ "a": 1, "b": 3 }');
  });
});
