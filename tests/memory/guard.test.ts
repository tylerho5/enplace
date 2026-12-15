import { describe, expect, it } from "vitest";
import { credentialReason } from "../../src/memory/guard.js";

const held = (rel: string, text: string) => credentialReason(rel, Buffer.from(text));

describe("personal file credential guard", () => {
  it.each([
    [".env", "FOO=bar\n"],
    [".env.local", "FOO=bar\n"],
    ["certs/server.pem", "x"],
    ["keys/id_ed25519", "x"],
    [".npmrc", "registry=x\n"],
    ["credentials.json", "{}"],
    ["client_secret_123.json", "{}"],
  ])("holds a file named like a credential: %s", (rel, text) => {
    expect(held(rel, text)).toMatch(/name marks a credential/);
  });

  it.each([
    ["a private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n"],
    ["an access token", "token is ghp_a1B2c3D4e5F6g7H8i9J0kLmN\n"],
    ["an AWS key id", "AKIAIOSFODNN7EXAMPLE1\n"],
    ["a credential assignment", "export OPENAI_API_KEY=abc123def456ghi789jkl\n"],
    ["a JSON web token", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
    ["a password in a URL", "postgres://app:s3cretpass9@db.internal:5432/app\n"],
  ])("holds text with %s and reports its line, never its value", (_what, text) => {
    const reason = held("plans/notes.md", `# Plan\n\n${text}`);
    expect(reason).toMatch(/line 3/);
    expect(reason).not.toContain(text.trim().slice(-8));
  });

  it.each([
    ["plain prose", "# Roadmap\n\nShip the token refresh flow, then rotate the API key.\n"],
    ["placeholders", "Set GITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }} and API_KEY=<your-key>\nurl: postgres://user:<password>@host/db\n"],
    ["a package name", "Use sk-learn-metrics-helper for scoring.\n"],
    ["a public key file", "ssh-ed25519 AAAA"],
    ["a sample env file", "API_KEY=\n"],
  ])("lets %s through", (what, text) => {
    const rel = what === "a public key file" ? "keys/id_ed25519.pub" : what === "a sample env file" ? ".env.example" : "plans/roadmap.md";
    expect(held(rel, text)).toBeNull();
  });
});
