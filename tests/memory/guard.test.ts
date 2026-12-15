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
    [".docker/config.json", "{}"],
    [".kube/config", "apiVersion: v1\n"],
    [".config/gh/hosts.yml", "github.com:\n"],
    [".aws/config", "[default]\nregion = us-east-1\n"],
    [".gnupg/pubring.kbx", "x"],
    ["notes/.ssh/config", "Host x\n"],
  ])("holds every file in a credential folder, whatever it holds: %s", (rel, text) => {
    expect(held(rel, text)).toMatch(/a folder that holds credentials/);
  });

  it.each([".vault-token", ".dockercfg", "kubeconfig", "staging.kubeconfig", ".s3cfg", ".boto"])("holds a credential file by its name: %s", (rel) => {
    expect(held(rel, "x")).toMatch(/name marks a credential/);
  });

  it.each([
    ["a Docker registry login", '{\n  "auths": {\n    "https://index.docker.io/v1/": { "auth": "dXNlcjpodW50ZXIy" }\n  }\n}\n'],
    ["a Kubernetes client key", "users:\n- name: me\n  user:\n    client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQpNSUlF\n"],
    ["a base64 private key elsewhere", `key: ${Buffer.from("-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n").toString("base64")}\n`],
    ["an npm auth token", "//registry.npmjs.org/:_authToken=abcdefgh1234\n"],
  ])("holds a copied config with %s, under any name", (_what, text) => {
    expect(held("plans/pasted.md", text)).toMatch(/looks like it holds/);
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
    ["a base64 public certificate", `ca: ${Buffer.from("-----BEGIN CERTIFICATE-----\nMIIB\n").toString("base64")}\n`],
    ["a folder named like a tool", "Notes on .dockerignore and the kube rollout\n"],
  ])("lets %s through", (what, text) => {
    const rel = what === "a public key file" ? "keys/id_ed25519.pub" : what === "a sample env file" ? ".env.example" : "plans/roadmap.md";
    expect(held(rel, text)).toBeNull();
  });

  it("finds a credential after a placeholder that matches the same pattern first", () => {
    expect(held("plans/notes.md", "token = some-placeholder-words-here\nAPI_KEY=abc123def456ghi789jkl\n")).toMatch(/credential assignment \(line 2\)/);
  });

    it("scans a file of one long run of characters in linear time", () => {
    for (const ch of ["x", "a1", "a.", "x:"]) {
      const started = performance.now();
      expect(held("plans/big.md", ch.repeat((1 << 20) / ch.length))).toBeNull();
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });
});
