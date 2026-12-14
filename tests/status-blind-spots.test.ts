import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { installClaudePlugin, setupCli, type Fixture } from "./helpers/cli-fixture.js";
import { git } from "./helpers/git.js";

// Status reports what a sync would ask the user, for every settings surface sync writes.

let fx: Fixture;
afterEach(() => fx?.restore());

type Json = { needs_you: { reason_code: string; action: string }[]; unchanged: { items: string[]; reason_code: string; reason: string }[]; effect: { item: string; agent: string; scope: string; layer: string; before: string; after: string; state: string }[] };
const cmd = async (...argv: string[]) => JSON.parse((await run([...argv, "--json"], fx.deps)).stdout) as Json;
const asks = (out: Json, code: string) => out.needs_you.filter((n) => n.reason_code === code).map((n) => n.action);
// The files status names as drifted, which is where a pending render says what it would rewrite.
const driftText = (out: Json) => out.unchanged.filter((u) => u.reason_code === "config_drift").map((u) => u.reason).join("; ");

const BILLING = "github.com/acme/billing-worker";
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const codexTrust = (dir: string) => `[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`;
const CODEX_INVENTORY = (agent: string) =>
  `[[plugins]]\nagent = "${agent}"\nid = "bar@m1"\nname = "bar"\nmarketplace = "m1"\nscope = "user"\nprojects = []\nenabled = true\nskills = []\nmcp = []\n`;

describe("user-scope skill overrides", () => {
  it("status asks about a value the file holds that sync would not overwrite", async () => {
    fx = setupCli(`[skills]\npr = { agents = ["claude"], repos = ["${BILLING}"] }\n`);
    git(fx.billing, "commit", "-q", "--allow-empty", "-m", "init");
    // Claude reads the checkout's skills through a folder it shares with other agents, so pr stays linked at user scope and is turned off there.
    mkdirSync(join(fx.billing, ".agents/skills"), { recursive: true });
    mkdirSync(join(fx.billing, ".claude"), { recursive: true });
    symlinkSync("../.agents/skills", join(fx.billing, ".claude/skills"), "junction");
    const settings = join(fx.home, ".claude/settings.json");
    const held = jsonText({ skillOverrides: { pr: "on" } });
    write(settings, held);

    const synced = await cmd("sync");
    const status = await cmd("status");

    expect(asks(synced, "hand_override_conflict")).toHaveLength(1);
    expect(asks(synced, "hand_override_conflict")[0]).toContain(settings);
    expect(asks(status, "hand_override_conflict")).toEqual(asks(synced, "hand_override_conflict"));
    expect(readFileSync(settings, "utf8")).toBe(held);
  }, 240_000);
});

describe("checkout plugin overrides", () => {
  it("status asks about a plugin entry the file sets by hand, as sync does", async () => {
    const policy = `[plugins]\nbar = { on = [{ agents = { except = ["claude"] } }, { agents = ["claude"], repos = { except = ["${BILLING}"] } }] }\n`;
    const inventory = `[[plugins]]\nagent = "claude"\nid = "bar@m1"\nname = "bar"\nmarketplace = "m1"\nscope = "user"\nprojects = []\nenabled = true\nskills = []\nmcp = []\n`;
    fx = setupCli(policy, { "devices/macbook.toml": inventory });
    installClaudePlugin(fx.home, "bar@m1", []);
    const local = join(fx.billing, ".claude/settings.local.json");
    const held = jsonText({ enabledPlugins: { "bar@m1": true } });
    write(local, held);

    const synced = await cmd("sync");
    const status = await cmd("status");

    expect(asks(synced, "hand_edited")).toHaveLength(1);
    expect(asks(synced, "hand_edited")[0]).toContain(local);
    expect(asks(status, "hand_edited")).toEqual(asks(synced, "hand_edited"));
    expect(readFileSync(local, "utf8")).toBe(held);
  }, 240_000);
});

describe("checkout codex plugin overrides", () => {
  it("status reports no drift once sync has settled the lever in the checkout", async () => {
    const policy = `[plugins]\nbar = { on = [{ agents = { except = ["codex"] } }, { agents = ["codex"], repos = { except = ["${BILLING}"] } }] }\n`;
    fx = setupCli(policy, { "devices/macbook.toml": CODEX_INVENTORY("codex") });
    write(join(fx.home, ".codex/config.toml"), `${codexTrust(fx.billing)}[plugins."bar@m1"]\nenabled = true\n`);

    await cmd("sync");
    const file = join(fx.billing, ".codex/config.toml");
    const settled = readFileSync(file, "utf8");
    expect(settled).toContain("enabled = false");

    const status = await cmd("status");

    expect(asks(status, "config_drift")).toEqual([]);
    expect(driftText(status)).not.toContain(file);
    expect(readFileSync(file, "utf8")).toBe(settled);
  }, 240_000);
});

describe("user-scope plugin overrides", () => {
  it("status asks about a user-scope entry a sync would rewrite", async () => {
    const policy = `[plugins]\nbar = { agents = ["codex"] }\n`;
    fx = setupCli(policy, { "devices/macbook.toml": CODEX_INVENTORY("codex") });
    const user = join(fx.home, ".codex/config.toml");
    write(user, `${codexTrust(fx.billing)}[plugins."bar@m1"]\nenabled = false\n`);

    const before = await cmd("status");
    expect(driftText(before)).toContain(user);

    await cmd("sync");
    const settled = readFileSync(user, "utf8");
    expect(settled).toContain("enabled = true");

    const after = await cmd("status");
    expect(asks(after, "config_drift")).toEqual([]);
    expect(driftText(after)).not.toContain(user);
    expect(readFileSync(user, "utf8")).toBe(settled);
  }, 240_000);
});

describe("user-scope plugin planning", () => {
  it("a dry run plans the user-scope plugin file the real sync writes", async () => {
    const policy = `[plugins]\nbar = { agents = ["codex"] }\n`;
    fx = setupCli(policy, { "devices/macbook.toml": CODEX_INVENTORY("codex") });
    const user = join(fx.home, ".codex/config.toml");
    write(user, `${codexTrust(fx.billing)}[plugins."bar@m1"]\nenabled = false\n`);

    const dry = await cmd("sync", "--dry-run");
    expect(dry.effect).toContainEqual({ item: "plugin:bar", agent: "codex", scope: "user", layer: "config", before: "outdated", after: "enabled", state: "planned" });

    await cmd("sync");
    expect(readFileSync(user, "utf8")).toContain("enabled = true");
  }, 240_000);

  it("status names a missing record, not a file whose entries already match", async () => {
    const policy = `[plugins]\nbar = { agents = ["codex"] }\n`;
    fx = setupCli(policy, { "devices/macbook.toml": CODEX_INVENTORY("codex") });
    const user = join(fx.home, ".codex/config.toml");
    const held = `${codexTrust(fx.billing)}[plugins."bar@m1"]\nenabled = true\n`;
    write(user, held);

    const before = await cmd("status");
    expect(driftText(before)).not.toContain("needs its plugin entries updated");
    expect(driftText(before)).toContain("needs only");
    expect(driftText(before)).toContain("not the file");

    await cmd("sync");
    const after = await cmd("status");
    expect(asks(after, "config_drift")).toEqual([]);
    expect(readFileSync(user, "utf8")).toBe(held);
  }, 240_000);
});

describe("a plugin the policy stops asking for", () => {
  it("is named in status with the value a sync restores", async () => {
    const policy = `[plugins]\nbar = { agents = ["codex"] }\n`;
    fx = setupCli(policy, { "devices/macbook.toml": CODEX_INVENTORY("codex") });
    const user = join(fx.home, ".codex/config.toml");
    write(user, `${codexTrust(fx.billing)}[plugins."bar@m1"]\nenabled = false\n`);
    await cmd("sync");
    writeFileSync(join(fx.clone, "enplace.toml"), "[plugins]\n");

    const status = await cmd("status");
    // status names the item, as an observation of where it is now.
    expect(status.effect).toContainEqual({ item: "plugin:bar", agent: "codex", scope: "user", layer: "config", before: "outdated", after: "outdated", state: "unchanged" });
    // the dry run previews the value the sync restores.
    const dry = await cmd("sync", "--dry-run");
    expect(dry.effect).toContainEqual({ item: "plugin:bar", agent: "codex", scope: "user", layer: "config", before: "outdated", after: "observed", state: "planned" });
  }, 240_000);
});
