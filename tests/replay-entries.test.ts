import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { setMcpIgnore, setReach, setRepoCopy } from "../src/policy/edit.js";
import { parsePolicy } from "../src/policy/parse.js";
import { give, nowhere } from "../src/policy/reach.js";
import { pull } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

// Replay re-applies each local entry edit on the remote file, and stops where the remote changed the same entry.
const SEED = "[plugins]\none = {}\ntwo = {}\n";

function pair(root: string, seed = SEED) {
  const bare = remote(root, seed);
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  return { bare, a, b };
}

const file = (clone: string) => join(clone, "enplace.toml");
const edit = (clone: string, fn: (text: string) => string, message: string) => {
  writeFileSync(file(clone), fn(readFileSync(file(clone), "utf8")));
  git(clone, "commit", "-qam", `enplace: ${message}`);
};
const reach = (clone: string) => parsePolicy(readFileSync(file(clone), "utf8"), []).policy.reach;

it("replay composes edits to different entries", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  edit(a, (t) => setReach(t, "plugin:one", null), "revoke plugin:one");
  edit(b, (t) => setReach(t, "plugin:two", nowhere()), "deny plugin:two");
  git(a, "push", "-q");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(Object.keys(reach(b))).toEqual(["plugin:two"]);
  expect(reach(b)["plugin:two"]).toEqual(nowhere());
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);

it("replay adds a new entry beside the remote's", async () => {
  const root = tempDir();
  const { a, b } = pair(root, "");
  edit(a, (t) => setReach(t, "plugin:one", nowhere()), "deny plugin:one");
  edit(b, (t) => setReach(t, "plugin:two", give(undefined, { agents: ["claude"], repos: null })), "give plugin:two");
  git(a, "push", "-q");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(Object.keys(reach(b)).sort()).toEqual(["plugin:one", "plugin:two"]);
}, 30_000);

it("replay carries a repo_copy change onto the remote's edit of the same entry", async () => {
  const root = tempDir();
  const { a, b } = pair(root, "[mcp.x]\ncommand = \"c\"\nagents = \"all\"\n");
  edit(a, (t) => setReach(t, "mcp:x", give(undefined, { agents: ["claude"], repos: null })), "limit mcp:x");
  edit(b, (t) => setRepoCopy(t, "mcp:x", give(undefined, { agents: ["pi"], repos: null })), "use the repo copy of mcp:x");
  git(a, "push", "-q");

  expect((await pull(b)).state).not.toBe("diverged");
  const { policy } = parsePolicy(readFileSync(file(b), "utf8"), []);
  expect(policy.repoCopy?.["mcp:x"]).toEqual(give(undefined, { agents: ["pi"], repos: null }));
  expect(policy.reach["mcp:x"]).toEqual(give(undefined, { agents: ["claude"], repos: null }));
}, 30_000);

it("an entry both sides changed parks the device and leaves both files as they are", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  edit(a, (t) => setReach(t, "plugin:one", give(undefined, { agents: ["pi"], repos: null })), "limit plugin:one");
  edit(b, (t) => setReach(t, "plugin:one", nowhere()), "deny plugin:one");
  git(a, "push", "-q");
  const head = git(b, "rev-parse", "HEAD");
  const before = readFileSync(file(b), "utf8");

  expect((await pull(b)).state).toBe("diverged");
  expect(git(b, "rev-parse", "HEAD")).toBe(head);
  // Git for Windows checks the file out with CRLF when the replay restores it.
  expect(readFileSync(file(b), "utf8").replace(/\r\n/g, "\n")).toBe(before);
}, 30_000);

// Appends at both ends, so git cannot rebase the other clone's edit and pull has to replay it.
const conflicting = (t: string) => `# remote\n${t}# remote\n`;
const [PIN, MINE, THEIRS] = ["a", "b", "c"].map((c) => c.repeat(40)) as [string, string, string];
const source = (pin: string, keys = "") => `[sources.lib]\nrepo = "https://example.com/o/lib"\n${keys}pin = "${pin}"\n`;
const FOLLOW = "follow = true\n";
const HOOK = `${SEED}[hook.fmt]\nevent = "after_tool"\ncommand = "fmt"\n`;

it.each<[string, string, (t: string) => string, (t: string) => string, Record<string, unknown>]>([
  ["ignore", SEED, (t) => setMcpIgnore(t, "claude", ["x"], true), conflicting, { claude: { mcp: { ignore: ["x"] } } }],
  ["unignore", `${SEED}[agents.claude.mcp]\nignore = ["x"]\n`, (t) => setMcpIgnore(t, "claude", [], true), conflicting, {}],
  ["unignore for an agent the policy defines", `${SEED}[agents.mine]\nextends = "generic"\n[agents.mine.mcp]\nignore = ["x"]\n`,
    (t) => setMcpIgnore(t, "mine", [], false), conflicting, { mine: { extends: "generic", mcp: {} } }],
  ["ignore beside the remote's own ignore for another agent", SEED, (t) => setMcpIgnore(t, "claude", ["x"], true), (t) => setMcpIgnore(t, "pi", ["y"], true),
    { claude: { mcp: { ignore: ["x"] } }, pi: { mcp: { ignore: ["y"] } } }],
])("replay lands a local %s", async (_n, seed, mine, theirs, agents) => {
  const root = tempDir();
  const { a, b } = pair(root, seed);
  edit(a, theirs, "remote edit");
  edit(b, mine, "local edit");
  git(a, "push", "-q");

  expect((await pull(b)).state).toBe("ahead");
  const { policy, errors } = parsePolicy(readFileSync(file(b), "utf8"), []);
  expect(errors).toEqual([]);
  expect(policy.agents).toEqual(agents);
}, 30_000);

it("replay lands a source pin beside the remote's edit of another field", async () => {
  const root = tempDir();
  const { a, b } = pair(root, source(PIN));
  edit(a, () => source(PIN, 'ref = "dev"\n'), "remote edit");
  edit(b, () => source(MINE), "local edit");
  git(a, "push", "-q");

  expect((await pull(b)).state).toBe("ahead");
  expect(parsePolicy(readFileSync(file(b), "utf8"), []).policy.sources.lib).toMatchObject({ pin: MINE, ref: "dev", follow: false });
}, 30_000);

it("replay lands a local hook removal", async () => {
  const root = tempDir();
  const { a, b } = pair(root, HOOK);
  edit(a, conflicting, "remote edit");
  edit(b, (t) => setReach(t, "hook:fmt", null), "remove hook:fmt");
  git(a, "push", "-q");

  expect((await pull(b)).state).toBe("ahead");
  const text = readFileSync(file(b), "utf8");
  expect(text).toContain("# remote");
  expect(parsePolicy(text, []).policy.hook).toEqual({});
}, 30_000);

it.each<[string, string, (t: string) => string, (t: string) => string]>([
  ["an ignore list the remote changed too", SEED, (t) => setMcpIgnore(t, "claude", ["x"], true), (t) => setMcpIgnore(t, "claude", ["y"], true)],
  ["an ignore for an agent the remote removed", `${SEED}[agents.generic]\n`, (t) => setMcpIgnore(t, "generic", ["x"], false), (t) => t.replace(/\[agents\.generic\]\r?\n/, "")],
  ["another agent setting", SEED, (t) => `${t}[agents.claude]\nconnectors = "off"\n`, conflicting],
  ["another agent setting beside an ignore", SEED, (t) => `${t}[agents.claude.mcp]\nfile = ".mcp.json"\nignore = ["x"]\n`, conflicting],
  ["a new agent", SEED, (t) => `${t}[agents.generic]\n`, conflicting],
  ["a new hook", SEED, (t) => `${t}[hook.fmt]\nevent = "after_tool"\ncommand = "fmt"\n`, conflicting],
  ["a changed hook", HOOK, (t) => t.replace('command = "fmt"', 'command = "fmt2"'), conflicting],
  ["a hook removal the remote's edit conflicts with", HOOK, (t) => setReach(t, "hook:fmt", null), (t) => t.replace('command = "fmt"', 'command = "fmt2"')],
  ["a dashboard hub", SEED, (t) => `${t}[dashboard]\nhub = "a"\nurl = "http://a:4000"\n`, conflicting],
  ["a source pin the remote set to another commit", source(PIN), () => source(MINE), () => source(THEIRS)],
  ["a source pin the remote rolled back and stopped following", source(PIN, FOLLOW), () => source(MINE, FOLLOW), () => source(THEIRS)],
  ["a source pin when the remote stopped following", source(PIN, FOLLOW), () => source(MINE, FOLLOW), () => source(PIN)],
  ["a source follow the remote answered with another pin", source(PIN), () => source(PIN, FOLLOW), () => source(THEIRS)],
  ["a min_version", SEED, (t) => `min_version = "0.1.0"\n${t}`, conflicting],
  ["a min_version beside an entry edit", SEED, (t) => `min_version = "0.1.0"\n${setReach(t, "plugin:two", nowhere())}`, conflicting],
])("replay parks the device instead of dropping %s", async (_n, seed, mine, theirs) => {
  const root = tempDir();
  const { a, b } = pair(root, seed);
  edit(a, theirs, "remote edit");
  edit(b, mine, "local edit");
  expect(parsePolicy(readFileSync(file(b), "utf8"), []).errors).toEqual([]);
  git(a, "push", "-q");
  const head = git(b, "rev-parse", "HEAD");

  expect((await pull(b)).state).toBe("diverged");
  expect(git(b, "rev-parse", "HEAD")).toBe(head);
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);
