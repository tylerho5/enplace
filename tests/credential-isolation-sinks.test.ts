import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capture, toDef } from "../src/capture.js";
import type { Device } from "../src/device.js";
import type { Runner } from "../src/exec.js";
import { importMachine } from "../src/importer.js";
import { redactRepoArg, redactUrl } from "../src/redact.js";
import { journalFile } from "../src/journal.js";
import { renderJson, renderText } from "../src/output.js";
import { CREDENTIAL_WORDS, inlineCredential, nativeCredential, parsePolicy, sourceUrlCredential, urlCredential } from "../src/policy/parse.js";
import { loadState } from "../src/state.js";
import { sync, type SyncDeps } from "../src/sync.js";
import { run } from "../src/cli.js";
import { installFixture, restoreEnv, saveEnv } from "./helpers/install.js";
import { git, tempDir } from "./helpers/git.js";

// The classification this file pins: a credential is any value carried by a URL (userinfo, query, opaque
// path segment or credential-named fragment) or by a credential-named field (a secret-word flag, an
// Authorization/Cookie header, or a KEY=VALUE token whose key is credential-marked). Everything else is
// ordinary configuration and must keep working.

const SECRET = "PROBE_CRED_4417";
const okRunner: Runner = async () => ({ status: 0, stdout: "", stderr: "" });
const BASE = "# policy\n";

let savedEnv: Record<string, string | undefined>;
beforeEach(() => {
  savedEnv = saveEnv();
});
afterEach(() => restoreEnv(savedEnv));

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

// Native definitions that carry the credential in a place the shared classifier must recognise.
const CREDENTIAL_SERVERS = [
  ["a url fragment token in a url field", { url: `https://mcp.example.com/mcp#access_token=${SECRET}` }],
  ["a url fragment token in a positional argument", { command: "npx", args: ["-y", "mcp-remote", `https://mcp.example.com/mcp#access_token=${SECRET}`] }],
  ["a credential-named --env value", { command: "npx", args: ["-y", "srv", "--env", `API_KEY=${SECRET}`] }],
  ["a credential-named --env= value", { command: "npx", args: ["-y", "srv", `--env=API_KEY=${SECRET}`] }],
  ["a credential-named -e value", { command: "npx", args: ["-y", "srv", "-e", `GITHUB_TOKEN=${SECRET}`] }],
  ["a credential-named positional assignment", { command: "npx", args: ["-y", "srv", `API_KEY=${SECRET}`] }],
  ["a query token in a positional url", { command: "npx", args: ["-y", "mcp-remote", `https://mcp.example.com/mcp?api_key=${SECRET}`] }],
  ["userinfo in a positional url", { command: "npx", args: ["-y", "mcp-remote", `https://user:${SECRET}@mcp.example.com/mcp`] }],
  ["an Authorization header", { command: "npx", args: ["-y", "srv", "--header", `Authorization: Bearer ${SECRET}`] }],
] as const;

// Ordinary configuration: none of these may be refused, or the classifier is useless.
const CLEAN_SERVERS = [
  ["a scoped package install", { command: "npx", args: ["-y", "@scope/server"] }],
  ["a plain remote url", { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp"] }],
  ["an env assignment with an ordinary key", { command: "npx", args: ["-y", "srv", "--env", "LOG_LEVEL=debug"] }],
  ["an -e assignment with an ordinary key", { command: "npx", args: ["-y", "srv", "-e", "NODE_ENV=production"] }],
  ["a header that is not sensitive", { command: "npx", args: ["-y", "srv", "--header", "X-Trace: on"] }],
  ["a flag whose name is a secret word but has no value", { command: "npx", args: ["-y", "srv", "--token"] }],
] as const;

// ---- a two-file fixture: a bare remote and one device HOME -------------------------------------------------

function remote(policy = `${BASE}`): string {
  const root = tempDir();
  const bare = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  writeFileSync(join(seed, "enplace.toml"), policy);
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=s", "-c", "user.email=s@example.com", "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");
  return bare;
}

function device(bare: string) {
  const home = join(tempDir(), "home");
  const clone = join(home, "skills");
  mkdirSync(home, { recursive: true });
  git(home, "clone", "-q", bare, clone);
  git(clone, "config", "user.name", "t");
  git(clone, "config", "user.email", "t@example.com");
  write(join(home, ".config/enplace/device.toml"), `device = "probe"\nrepo = ${JSON.stringify(clone)}\nsearch_roots = []\n`);
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  writeFileSync(join(home, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
  const deps: SyncDeps = {
    run: okRunner, cwd: home, env: process.env, getSecret: async () => null, setSecret: async () => undefined,
    managedSettingsFile: join(home, "managed-settings.json"),
  };
  const piServers = (servers: Record<string, unknown>) =>
    write(join(home, ".pi/agent/mcp-adapter.json"), JSON.stringify({ mcpServers: servers }));
  return { home, clone, bare, deps, piServers };
}

const asDevice = (home: string): Device => ({ device: "probe", repo: join(home, "skills"), searchRoots: [], linkKind: "symlink" });

// ---- the synced policy, the printed result and the journal are public sinks --------------------------------

describe("a native credential never reaches a synced or printed sink", () => {
  it.each(CREDENTIAL_SERVERS)("refuses %s and keeps it out of the policy, output and journal", async (_label, server) => {
    const d = device(remote());
    d.piServers({ remote: server });

    const r = await sync({ scope: "all", quiet: false }, d.deps);
    expect(r.needsYou.map((n) => n.reason_code)).toContain("capture_secret_inline");

    const printed = renderText(r) + renderJson(r) + JSON.stringify(r);
    expect(printed).not.toContain(SECRET);
    expect(git(d.bare, "show", "main:enplace.toml")).not.toContain(SECRET);
    expect(readFileSync(join(d.clone, "enplace.toml"), "utf8")).not.toContain(SECRET);
    expect(readFileSync(journalFile(), "utf8")).not.toContain(SECRET);
  });

  it("keeps a credential-named env value in the store and only its name in the policy", async () => {
    const d = device(remote());
    const stored: [string, string][] = [];
    d.piServers({ clean: { command: "srv", env: { API_KEY: SECRET } } });

    const r = await sync({ scope: "all", quiet: false }, { ...d.deps, setSecret: async (k, v) => void stored.push([k, v]) });
    expect(stored).toEqual([["API_KEY", SECRET]]);
    const policy = readFileSync(join(d.clone, "enplace.toml"), "utf8");
    expect(policy).toContain("env = [\"API_KEY\"]");
    expect(policy).not.toContain(SECRET);
    expect(renderText(r) + renderJson(r) + readFileSync(journalFile(), "utf8")).not.toContain(SECRET);
  });

  it("leaves an owned entry alone when its native value gains a credential", async () => {
    const d = device(remote());
    d.piServers({ remote: { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp"] } });
    await sync({ scope: "all", quiet: false }, d.deps);
    expect(readFileSync(join(d.clone, "enplace.toml"), "utf8")).toContain("mcp:remote");

    d.piServers({ remote: { command: "npx", args: ["-y", "mcp-remote", `https://mcp.example.com/mcp#access_token=${SECRET}`] } });
    const r = await sync({ scope: "all", quiet: false }, d.deps);
    expect(renderText(r) + renderJson(r) + JSON.stringify(r)).not.toContain(SECRET);
    expect(git(d.bare, "show", "main:enplace.toml")).not.toContain(SECRET);
    expect(git(d.bare, "show", "main:enplace.toml")).toContain("https://mcp.example.com/mcp");
  });
});

describe("capture refuses a credential-bearing definition", () => {
  it.each(CREDENTIAL_SERVERS)("with %s", async (_label, server) => {
    const d = device(remote());
    d.piServers({ remote: server });
    const out = await capture(asDevice(d.home), BASE, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });
    expect(out.text).toBe(BASE);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
});

describe("import refuses a credential-bearing definition", () => {
  it.each(CREDENTIAL_SERVERS)("with %s", async (_label, server) => {
    const d = device(remote());
    d.piServers({ remote: server });
    const r = await importMachine(asDevice(d.home), { state: loadState(), env: process.env });
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(r.policyText).not.toContain(SECRET);
    expect(JSON.stringify({ plan: r.plan, needsYou: r.needsYou })).not.toContain(SECRET);
  });
});

describe("the import plan it prints carries no credential", () => {
  it.each(CREDENTIAL_SERVERS)("with %s", async (_label, server) => {
    const d = device(remote());
    d.piServers({ remote: server });
    const r = await run(["import"], d.deps);
    // A plan without --yes: nothing is written, so the printed text is the whole sink.
    expect(r.stdout).toContain("Plan:");
    expect(r.stdout).toContain("Policy (");
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });
});

const policyWith = (server: { command?: string; args?: readonly string[]; url?: string }) => {
  const lines = ["[mcp.remote]"];
  if (server.command) lines.push(`command = ${JSON.stringify(server.command)}`);
  if (server.url) lines.push(`url = ${JSON.stringify(server.url)}`);
  if (server.args) lines.push(`args = [${server.args.map((a) => JSON.stringify(a)).join(", ")}]`);
  return `${BASE}${lines.join("\n")}\n`;
};

describe("the policy parser refuses a hand-edited credential", () => {
  it.each(CREDENTIAL_SERVERS)("with %s", (_label, server) => {
    const { errors } = parsePolicy(policyWith(server), []);
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/credential/)]);
  });
});

describe("a hand-edited credential is the documented secret_value refusal", () => {
  it.each(CREDENTIAL_SERVERS)("with %s", async (_label, server) => {
    const d = device(remote(policyWith(server)));
    const r = await run(["explain", "mcp:remote"], d.deps);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("contains a secret value in");
    expect(r.stdout).toContain("The value is hidden");
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });
});

describe("a clean definition is still accepted and captured", () => {
  it.each(CLEAN_SERVERS)("accepts %s", (_label, server) => {
    expect("def" in toDef(server as unknown as Record<string, unknown>, join(tempDir(), "home"))).toBe(true);
  });

  it("accepts an ordinary env assignment in a policy", () => {
    const text = `${BASE}[mcp.srv]\ncommand = "npx"\nargs = ["-y", "srv", "--env", "LOG_LEVEL=debug"]\n`;
    expect(parsePolicy(text, []).errors).toEqual([]);
  });

  it.each([
    ["an anchor fragment", "https://mcp.example.com/mcp#tools"],
    ["a short fragment", "https://mcp.example.com/mcp#v2"],
    ["a query-free fragment on a repo url", "https://github.com/o/r.git#readme"],
  ])("accepts %s", (_label, url) => {
    expect(parsePolicy(`${BASE}[mcp.srv]\nurl = ${JSON.stringify(url)}\n`, []).errors).toEqual([]);
  });

  it("captures a clean remote server", async () => {
    const d = device(remote());
    d.piServers({ remote: { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp"] } });
    const out = await capture(asDevice(d.home), BASE, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });
    expect(out.needsYou).toEqual([]);
    expect(out.text).toContain("https://mcp.example.com/mcp");
  });
});

// ---- the value must not influence any public sink ----------------------------------------------------------

describe("varying the credential never changes a public sink", () => {
  const runTwice = async (server: (secret: string) => Record<string, unknown>) => {
    const d = device(remote());
    const once = async (secret: string) => {
      d.piServers({ remote: server(secret) });
      const out = await capture(asDevice(d.home), BASE, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });
      return JSON.stringify({ text: out.text, changes: out.changes, effects: out.effects, conflicts: out.conflicts, needsYou: out.needsYou });
    };
    return [await once(`${SECRET}_a`), await once(`${SECRET}_b`)];
  };

  it.each([
    ["a refused fragment token", (s: string) => ({ url: `https://mcp.example.com/mcp#access_token=${s}` })],
    ["a refused credential-named argument", (s: string) => ({ command: "npx", args: ["--env", `API_KEY=${s}`] })],
    ["an accepted env name", (s: string) => ({ command: "srv", env: { API_KEY: s } })],
  ])("for %s", async (_label, server) => {
    const [a, b] = await runTwice(server);
    expect(a).toBe(b);
    expect(a).not.toContain(SECRET);
  });
});

// ---- install's own diagnostic sinks -----------------------------------------------------------------------

describe("install never prints a repository credential from a url fragment", () => {
  const fragment = (port = 1) => `https://127.0.0.1:${port}/skills.git#access_token=${SECRET}`;

  it("redacts the fragment when the clone fails", async () => {
    const f = installFixture();
    const r = await run(["install", fragment(), "--json"], f.deps);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(r.stdout).toContain("[redacted]");
  });

  it("redacts the fragment on a repo mismatch", async () => {
    const f = installFixture();
    git(f.home, "clone", "-q", f.bare, join(f.home, "skills"));
    const r = await run(["install", fragment(), "--json"], f.deps);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(r.stdout).toContain("[redacted]");
  });

  it("redacts an opaque fragment token", async () => {
    const f = installFixture();
    const r = await run(["install", `https://127.0.0.1:1/skills.git#${SECRET}aB3dE5gH9`, "--json"], f.deps);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it.each(CREDENTIAL_WORDS)("masks a %s= parameter the classifier treats as a credential", (name) => {
    for (const url of [`https://h/x.git?${name}=value`, `https://h/x.git#${name}=value`]) {
      expect(urlCredential(url)).toBe(true);
      expect(redactUrl(url)).toContain(`${name}=[redacted]`);
    }
  });

  it.each([
    ["/local/x?pat=SECRET123", "/local/x?pat=[redacted]"],
    ["/local/x?pwd=SECRET123", "/local/x?pwd=[redacted]"],
    ["/local/x?passwd=SECRET123", "/local/x?passwd=[redacted]"],
    ["/local/x?bearer=SECRET123", "/local/x?bearer=[redacted]"],
    ["/local/x?my_pat=SECRET123", "/local/x?my_pat=[redacted]"],
    ["/local/x?userPat=SECRET123", "/local/x?userPat=[redacted]"],
    ["/local/x#pat=SECRET123", "/local/x#pat=[redacted]"],
    ["/local/x#/callback?pat=SECRET123", "/local/x#/callback?pat=[redacted]"],
    ["/local/x?a=1&PAT=SECRET123&b=2", "/local/x?a=1&PAT=[redacted]&b=2"],
    ["/local/x?a=1?pat=SECRET123", "/local/x?a=1?pat=[redacted]"],
    ["/local/x?token1234567890abcdefgh=SECRET123", "/local/x?token1234567890abcdefgh=[redacted]"],
    ["https://h.example/x?pat=SECRET123", "https://h.example/x?pat=[redacted]"],
  ])("masks the credential-named parameter in %s", (text, expected) => {
    expect(redactUrl(text)).toBe(expected);
  });

  it.each(["/local/x?path=/tmp", "/local/x?pattern=abc", "/local/x#path=/tmp", "/local/x?a=1&dispatch=on"])(
    "leaves the ordinary parameter in %s alone", (text) => {
      expect(redactUrl(text)).toBe(text);
    });

  it("leaves a URL without userinfo, query or fragment and a local path alone", () => {
    expect(redactUrl("https://h/x.git")).toBe("https://h/x.git");
    expect(redactUrl("/local/path/skills.git")).toBe("/local/path/skills.git");
  });

  // The source-add refusal prints redactUrl(repo) for whatever sourceUrlCredential flags, so each part that
  // classifier inspects has to be masked, whatever its name or shape.
  it.each([
    ["a bare opaque query", "https://h.example/x.git?glpat-abcdefghij1234567890", ["glpat-abcdefghij1234567890"]],
    ["a query parameter with an ordinary name", "https://h.example/x.git?code=abc123", ["abc123"]],
    ["an ordinary query parameter after another", "https://h.example/x.git?a=1&sid=s3cr3tv4lue", ["s3cr3tv4lue"]],
    ["a bare fragment", "https://h.example/x.git#abc123", ["abc123"]],
    ["a word fragment", "https://h.example/x.git#readme", ["readme"]],
    ["a fragment parameter with an ordinary name", "https://h.example/x.git#state=abc123", ["abc123"]],
    ["a query and a fragment", "https://h.example/x.git?code=abc123#frag456", ["abc123", "frag456"]],
    ["a username only", "https://tok9876@h.example/x.git", ["tok9876"]],
    ["a username and password", "https://alice:pw5555@h.example/x.git", ["alice", "pw5555"]],
    ["an ssh URL with a password", "ssh://git:pw5555@h.example/x.git", ["pw5555"]],
    ["an ssh URL with a query", "ssh://git@h.example/x.git?code=abc123", ["abc123"]],
  ])("masks %s that the source classifier flags", (_label, url, secrets) => {
    expect(sourceUrlCredential(url)).toBe(true);
    const out = redactUrl(url);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(out).toContain("h.example/x.git");
  });

  it.each([
    ["a single quote before the query", "https://h.example/x'?SECRETxyz", ["SECRETxyz"]],
    ["a double quote before the fragment", 'https://h.example/x"#SECRETxyz', ["SECRETxyz"]],
    ["an angle bracket before the query", "https://h.example/x<?SECRETxyz", ["SECRETxyz"]],
  ])("masks a query or fragment that follows %s in the path", (_label, url, secrets) => {
    expect(sourceUrlCredential(url)).toBe(true);
    const out = redactUrl(url);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(out).toContain("h.example/x");
  });

  // These do not parse as a URL with userinfo (the classifier may not flag them), but a refusal or a tool's
  // diagnostic can still quote them, so the text up to the last `@` of the token is masked.
  it.each([
    ["a slash in the password", "https://u:p/SECRET@h.example/x", ["SECRET"]],
    ["a hash in the password", "https://u:pSECRET#@h/x", ["pSECRET"]],
    ["a question mark in the password", "https://u:pSECRET?@h/x", ["pSECRET"]],
    ["an ssh URL with a password", "ssh://git:pSECRET/x@h/y", ["pSECRET"]],
  ])("masks userinfo that holds a path or query delimiter: %s", (_label, url, secrets) => {
    const out = redactUrl(url);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(out).toContain("[redacted]@");
  });

  it("leaves a bare ssh login alone and still masks any other userinfo", () => {
    expect(redactUrl("ssh://git@h.example/x.git")).toBe("ssh://git@h.example/x.git");
    expect(redactUrl("git+ssh://git@h.example/x.git")).toBe("git+ssh://git@h.example/x.git");
    expect(redactUrl("https://git@h.example/x.git")).toBe("https://[redacted]@h.example/x.git");
    expect(redactUrl("ssh://git:pw5555@h.example/x.git")).toBe("ssh://[redacted]@h.example/x.git");
    expect(redactUrl("ssh://git@h.example/x.git?code=abc123")).toBe("ssh://git@h.example/x.git?[redacted]");
  });

  it("masks a source URL with a space before its query, as source add receives it in one argument", () => {
    const url = "https://h.example/a b?SECRETxyz";
    expect(sourceUrlCredential(url)).toBe(true);
    expect(redactRepoArg(url)).not.toContain("SECRETxyz");
  });

  it.each([
    ["a quote inside the query", "see https://h/x?code=ab'cd then", "see https://h/x?[redacted] then", ["ab'cd"]],
    ["a bracket inside the fragment", "at https://h/x#tok<en>9 end", "at https://h/x#[redacted] end", ["tok<en>9"]],
    ["a trailing comma", "see https://h/x?a=1, then", "see https://h/x?[redacted], then", ["a=1"]],
    ["a trailing period at end of text", "see https://h/x?a=1.", "see https://h/x?[redacted].", ["a=1"]],
    ["a closing parenthesis", "(see https://h/x#frag456)", "(see https://h/x#[redacted])", ["frag456"]],
    ["a trailing colon after a quote", "unable to access 'https://h/x?code=abc123': 403", "unable to access 'https://h/x?[redacted]: 403", ["abc123"]],
  ])("masks to the next whitespace and keeps trailing punctuation outside: %s", (_label, text, expected, secrets) => {
    const out = redactUrl(text);
    expect(out).toBe(expected);
    for (const s of secrets) expect(out).not.toContain(s);
  });

  it("masks a flagged URL inside free text and keeps the text around it", () => {
    const out = redactUrl("fatal: unable to access 'https://h.example/x.git?code=abc123': 403");
    expect(out).not.toContain("abc123");
    expect(out).toMatch(/^fatal: unable to access 'https:\/\/h\.example\/x\.git\?[^']*: 403$/);
  });
});

// ---- the CredentialFlow model's differential vectors -------------------------------------------------------
// `lean/Model/CredentialFlow.lean` computes these verdicts from its own classifier; comparing them with
// the production classifier here is what ties the model to the code. The 33 vectors and 8 repo URLs are the
// model's own, including the four boundary cases it pins as known gaps.

const MODEL_CLASSIFIER_VECTORS: [string, boolean, { command?: string; args?: string[]; url?: string; env?: string[] }][] = [
  ["query token url", true, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp?api_key=TOKEN123"] }],
  ["userinfo url", true, { command: "npx", args: ["-y", "mcp-remote", "https://user:pass@mcp.example.com/mcp"] }],
  ["opaque path url", true, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] }],
  ["fragment token url", true, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp#access_token=TOKEN123"] }],
  ["semicolon fragment param", true, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp#a=1;token=X"] }],
  ["opaque second fragment part", true, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp#abcdef/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] }],
  ["20-char opaque path segment", true, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/abcdefghij1234567890"] }],
  ["opaque fragment url", true, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] }],
  ["--header Authorization", true, { command: "npx", args: ["-y", "srv", "--header", "Authorization: Bearer TOKEN123"] }],
  ["-H Authorization", true, { command: "npx", args: ["-y", "srv", "-H", "Authorization: Bearer TOKEN123"] }],
  ["--header=Authorization", true, { command: "npx", args: ["-y", "srv", "--header=Authorization: Bearer TOKEN123"] }],
  ["--headers=Authorization", true, { command: "npx", args: ["-y", "srv", "--headers=Authorization: Bearer TOKEN123"] }],
  ["--header Cookie", true, { command: "npx", args: ["-y", "srv", "--header", "Cookie: session=TOKEN123"] }],
  ["--header X-Api-Key", true, { command: "npx", args: ["-y", "srv", "--header", "X-Api-Key: TOKEN123"] }],
  ["--env API_KEY=X", true, { command: "npx", args: ["-y", "srv", "--env", "API_KEY=X"] }],
  ["-e GITHUB_TOKEN=X", true, { command: "npx", args: ["-y", "srv", "-e", "GITHUB_TOKEN=X"] }],
  ["positional API_KEY=X", true, { command: "npx", args: ["-y", "srv", "API_KEY=X"] }],
  ["--api-key=abc", true, { command: "npx", args: ["-y", "srv", "--api-key=abc"] }],
  ["--cookie=abc", true, { command: "npx", args: ["-y", "srv", "--cookie=abc"] }],
  ["url field userinfo", true, { command: "npx", args: ["-y", "srv"], url: "https://u:hunter2@h/mcp" }],
  ["clean scoped package", false, { command: "npx", args: ["-y", "@scope/server"] }],
  ["clean remote url", false, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp"] }],
  ["non-sensitive header name", false, { command: "npx", args: ["-y", "srv", "--header", "X-Trace: on"] }],
  ["empty header value", false, { command: "npx", args: ["-y", "srv", "--header="] }],
  ["fragment parts without an opaque segment", false, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp#abcdef/123456789012345678901234"] }],
  ["empty fragment param value", false, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp#access_token="] }],
  ["plain fragment", false, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp#install"] }],
  ["19-char path segment", false, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/o/some-repo-name-2024"] }],
  ["20+ letter-only path segment", false, { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/o/some-very-long-repo-name-here"] }],
  ["empty KEY=VALUE value", false, { command: "npx", args: ["-y", "srv", "API_KEY="] }],
  ["non-secret KEY=VALUE", false, { command: "npx", args: ["-y", "srv", "-e", "LOG_LEVEL=debug"] }],
  ["env value stays out of the policy", false, { command: "npx", args: ["-y", "srv"], env: ["OPENAI_API_KEY"] }],
  ["client secret stays out of the policy", false, { url: "https://mcp.slack.com/mcp" }],
];

const MODEL_NATIVE_VECTORS: [string, boolean, Record<string, string>][] = [
  ["native Authorization header", true, { Authorization: "Bearer TOKEN123" }],
  ["native token key", true, { bearerToken: "abc123" }],
  ["native tool filter", false, { directTools: "search", excludeTools: "notion-query-data-sources" }],
];

const MODEL_REDACT_CORPUS: [string, string[]][] = [
  ["https://probe-user:PROBE_FAKE_TOKEN@127.0.0.1:1/skills.git", ["PROBE_FAKE_TOKEN", "probe-user"]],
  ["https://127.0.0.1:1/skills.git?token=PROBE_FAKE_TOKEN", ["PROBE_FAKE_TOKEN"]],
  ["https://ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e@github.com/acme/skills.git", ["ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e"]],
  ["https://gitlab.com/acme/skills.git?private_token=glpat-9f3a2b1c4d5e", ["glpat-9f3a2b1c4d5e"]],
  ["https://gitlab.com/acme/skills.git?Token=AbCdEf012345", ["AbCdEf012345"]],
  ["https://h.example.com/acme/skills.git?x=1&api_key=k_9f3a2b1c4d5e&y=2", ["k_9f3a2b1c4d5e"]],
  ["https://h.example.com/acme/skills.git#access_token=gh9f3a2b1c4d5e", ["gh9f3a2b1c4d5e"]],
  ["https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b", ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"]],
];

describe("the CredentialFlow model agrees with the implementation", () => {
  it.each(MODEL_CLASSIFIER_VECTORS)("classifies %s as %s", (_label, refused, def) => {
    expect(inlineCredential(def)).toBe(refused);
  });

  it.each(MODEL_NATIVE_VECTORS)("classifies %s as %s", (_label, refused, extras) => {
    expect(nativeCredential(extras)).toBe(refused);
  });

  it.each(MODEL_REDACT_CORPUS)("redacts %s", (url, secrets) => {
    expect(urlCredential(url)).toBe(true);
    for (const s of secrets) expect(redactUrl(url)).not.toContain(s);
  });
});

// ---- a syntax error must not echo the document --------------------------------------------------------------

describe("a TOML syntax error does not print the line it failed on", () => {
  it.each([
    ["an unquoted value", `[mcp.x]\ncommand = ${SECRET}\n`],
    ["an unterminated array", `[mcp.x]\nargs = ["${SECRET}"`],
    ["trailing junk after a string", `[mcp.x]\ncommand = "npx" ${SECRET}\n`],
  ])("with %s", (_label, text) => {
    const { errors } = parsePolicy(text, []);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/^invalid TOML/);
    expect(errors[0]!.message).not.toContain(SECRET);
  });

  it("keeps the line number so the error is still actionable", () => {
    const { errors } = parsePolicy(`[mcp.x]\ncommand = ${SECRET}\n`, []);
    expect(errors[0]!.message).toBe("invalid TOML (line 2)");
  });
});

// ---- a git failure must not quote the origin's credential --------------------------------------------------

describe("a failed fetch does not print a credential from the origin url", () => {
  it.each([
    ["a query token", "?token="],
    ["a fragment token", "#access_token="],
    ["a token after a ;", "?x=1;access_token="],
  ])("with %s", async (_label, sep) => {
    const d = device(remote());
    // A local origin that answers 403: git quotes the whole remote URL on the fatal line.
    const server = createServer((_req, res) => {
      res.writeHead(403);
      res.end();
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const port = (server.address() as AddressInfo).port;
    try {
      git(d.clone, "remote", "set-url", "origin", `http://127.0.0.1:${port}/skills.git${sep}${SECRET}`);
      const r = await sync({ scope: "all", quiet: false }, d.deps);
      expect(r.needsYou.length).toBeGreaterThan(0);
      expect(renderText(r) + renderJson(r)).not.toContain(SECRET);
      expect(renderText(r) + renderJson(r)).toContain("[redacted]");
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 30_000);
});
