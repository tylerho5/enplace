import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitBlobs } from "../../src/git.js";
import { git, tempDir } from "../helpers/git.js";

let trace: string;

beforeEach(() => {
  trace = join(tempDir(), "trace.json");
  process.env.GIT_TRACE2_EVENT = trace;
});

afterEach(() => {
  delete process.env.GIT_TRACE2_EVENT;
});

function repo(files: Record<string, string>): { dir: string; oid: (name: string) => string } {
  const dir = tempDir();
  git(dir, "init", "-q", "-b", "main");
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return { dir, oid: (name) => git(dir, "rev-parse", `HEAD:${name}`) };
}

// The helper's own commands run without the trace, so this counts only what the source under test started.
const started = (cmd: string) => {
  const text = existsSync(trace) ? readFileSync(trace, "utf8") : "";
  return text.split("\n").filter((l) => l.includes('"event":"start"') && l.includes(`"${cmd}"`)).length;
};

describe("blob reads inside a memory sync", () => {
  it("one cat-file process answers every blob an operation reads", async () => {
    const { dir, oid } = repo({ "a.md": "a\n", "b.md": "b\n" });
    const blobs = gitBlobs(dir, 1024);
    try {
      expect((await blobs.read(oid("a.md")))?.toString()).toBe("a\n");
      expect((await blobs.read(oid("b.md")))?.toString()).toBe("b\n");
      expect((await blobs.read(oid("a.md")))?.toString()).toBe("a\n");
    } finally {
      blobs.close();
    }
    expect(started("cat-file")).toBe(1);
  });

  it("a blob with newlines and a NUL byte comes back byte for byte", async () => {
    const body = Buffer.from("one\ntwo\n\0three\n", "utf8");
    const { dir, oid } = repo({ "bin.md": body.toString("latin1") });
    const blobs = gitBlobs(dir, 1024);
    try {
      expect(await blobs.read(oid("bin.md"))).toEqual(body);
    } finally {
      blobs.close();
    }
  });

  it("an object git does not have reads as missing and the next read still answers", async () => {
    const { dir, oid } = repo({ "a.md": "a\n" });
    const blobs = gitBlobs(dir, 1024);
    try {
      expect(await blobs.read("1".repeat(40))).toBeNull();
      expect((await blobs.read(oid("a.md")))?.toString()).toBe("a\n");
    } finally {
      blobs.close();
    }
  });

  it("a tree or a blob over the cap reads as missing and the next read still answers", async () => {
    const { dir, oid } = repo({ "a.md": "a\n", "big.md": "x".repeat(2048) });
    const blobs = gitBlobs(dir, 1024);
    try {
      expect(await blobs.read("HEAD^{tree}")).toBeNull();
      expect(await blobs.read(oid("big.md"))).toBeNull();
      expect((await blobs.read(oid("a.md")))?.toString()).toBe("a\n");
    } finally {
      blobs.close();
    }
  });

  it("a cat-file that exits at once reads as missing, not as a hang or a throw", async () => {
    const blobs = gitBlobs(tempDir(), 1024);
    try {
      expect(await blobs.read("1".repeat(40))).toBeNull();
      expect(await blobs.read("2".repeat(40))).toBeNull();
    } finally {
      blobs.close();
    }
    expect(await blobs.read("3".repeat(40))).toBeNull();
  });
});
