import { describe, expect, it } from "vitest";
import { isHubUnreachable, mirrorDivergedAction } from "../../src/memory/central.js";

describe("isHubUnreachable", () => {
  it.each([
    ["ssh: Could not resolve hostname workstation: nodename nor servname provided, or not known", true],
    ["ssh: Could not resolve hostname workstation: No such host is known.", true],
    ["ssh: connect to host workstation port 22: Connection refused", true],
    ["ssh: connect to host 100.64.0.2 port 22: Operation timed out", true],
    ["ssh: connect to host workstation port 22: Connection timed out", true],
    ["ssh: connect to host workstation port 22: No route to host", true],
    ["ssh: connect to host workstation port 22: Network is unreachable", true],
    ["fatal: unable to access 'https://h/m.git/': Failed to connect to h port 443 after 3 ms: Couldn't connect to server", true],
    ["fatal: unable to access 'https://h/m.git/': Could not resolve host: h", true],
    ["git fetch failed: timed out", false],
    ["Connection timed out during banner exchange", false],
    ["kex_exchange_identification: read: Connection reset by peer", false],
    ["Connection closed by 100.64.0.2 port 22", false],
    ["hub: Permission denied (publickey).", false],
    ["fatal: the remote end hung up unexpectedly", false],
    ["fatal: '/x/hub.git' does not appear to be a git repository", false],
    ["", false],
  ])("isHubUnreachable(%j) is %s", (reason, expected) => {
    expect(isHubUnreachable(reason)).toBe(expected);
  });
});

describe("mirrorDivergedAction", () => {
  it("prints a runnable push command when the mirror URL holds nothing to mask", () => {
    const a = mirrorDivergedAction("git@git.example:team/notes.git", "/hub/memory.git", "unrelated histories");
    expect(a).toContain("push --force git@git.example:team/notes.git refs/heads/main");
  });

  it("prints a runnable push command for an ssh mirror whose userinfo is a bare login", () => {
    const a = mirrorDivergedAction("ssh://git@git.example/team/notes.git", "/hub/memory.git", "unrelated histories");
    expect(a).toContain("push --force ssh://git@git.example/team/notes.git refs/heads/main");
  });

  it("names the configured mirror instead of printing a masked URL", () => {
    const a = mirrorDivergedAction("https://bot:s3cr3t@git.example/notes.git?token=abc123", "/hub/memory.git", "unrelated histories");
    expect(a).not.toMatch(/s3cr3t|abc123/);
    expect(a).toContain("push --force <the mirror URL from memory.toml> refs/heads/main");
  });
});
