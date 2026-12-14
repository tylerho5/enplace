import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { setupCli, type Fixture } from "./helpers/cli-fixture.js";
import { git } from "./helpers/git.js";

// Sync and status read the Codex skills-config region the same way: what one asks the user, the other asks, and
// status shows no drift for anything sync leaves alone.

let fx: Fixture;
afterEach(() => fx?.restore());

type Json = {
  unchanged: { reason_code: string }[];
  needs_you: { reason_code: string; action: string }[];
};
const cmd = async (...argv: string[]) => JSON.parse((await run([...argv, "--json"], fx.deps)).stdout) as Json;
const asks = (out: Json, code: string) => out.needs_you.filter((n) => n.reason_code === code).map((n) => n.action);
const drift = (out: Json) => [...out.unchanged, ...out.needs_you].filter((x) => x.reason_code === "config_drift");

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const POLICY = `[skills]\npr = { agents = ["codex"] }\n`;
const config = () => join(fx.home, ".codex/config.toml");
const repoCopy = () => join(fx.billing, ".agents/skills/pr/SKILL.md");
const entry = (path: string, enabled: boolean) => `[[skills.config]]\npath = ${JSON.stringify(path)}\nenabled = ${enabled}\n`;
const setup = () => {
  fx = setupCli(POLICY);
  write(repoCopy(), "---\nname: pr\ndescription: team\n---\n");
};
const holds = (path: string) => readFileSync(config(), "utf8").split(JSON.stringify(path)).length - 1;

describe("a Codex region whose body no longer matches what enplace wrote", () => {
  it("is a hand_edited ask from both sync and status, and never drift", async () => {
    setup();
    await cmd("sync");
    const text = readFileSync(config(), "utf8");
    const edited = text.replace("# enplace managed region end", `${entry("/elsewhere/SKILL.md", false)}# enplace managed region end`);
    expect(edited).not.toBe(text);
    writeFileSync(config(), edited);

    const synced = await cmd("sync");
    const status = await cmd("status");

    expect(asks(synced, "hand_edited")).toHaveLength(1);
    expect(asks(status, "hand_edited")).toEqual(asks(synced, "hand_edited"));
    expect(drift(status)).toEqual([]);
    expect(readFileSync(config(), "utf8")).toBe(edited);
  }, 240_000);

  it("is the same ask when the region's markers are malformed", async () => {
    setup();
    git(fx.billing, "commit", "-q", "--allow-empty", "-m", "init");
    const broken = "# enplace managed region begin\n";
    write(config(), broken);

    const synced = await cmd("sync");
    const status = await cmd("status");

    expect(asks(synced, "hand_edited")).toHaveLength(1);
    expect(asks(status, "hand_edited")).toEqual(asks(synced, "hand_edited"));
    expect(drift(status)).toEqual([]);
    expect(readFileSync(config(), "utf8")).toBe(broken);
  }, 240_000);

  it("is not what a plugins table codex left inside the region looks like to status", async () => {
    setup();
    await cmd("sync");
    const text = readFileSync(config(), "utf8");
    const edited = text.replace("# enplace managed region end", `[plugins."x@m"]\nenabled = true\n# enplace managed region end`);
    expect(edited).not.toBe(text);
    writeFileSync(config(), edited);

    const status = await cmd("status");

    expect(asks(status, "hand_edited")).toEqual([]);
    expect(drift(status)).toEqual([]);
  }, 240_000);
});

describe("a Codex entry outside the region that enables a skill the policy hides", () => {
  it("is a hand_override_conflict from both sync and status, with no second entry for the path", async () => {
    setup();
    const held = entry(repoCopy(), true);
    write(config(), held);

    const synced = await cmd("sync");
    const status = await cmd("status");

    const [ask] = asks(synced, "hand_override_conflict");
    expect(asks(synced, "hand_override_conflict")).toHaveLength(1);
    for (const part of [config(), repoCopy(), "true", "false"]) expect(ask).toContain(part);
    expect(asks(status, "hand_override_conflict")).toEqual([ask]);
    expect(drift(status)).toEqual([]);
    expect(readFileSync(config(), "utf8")).toBe(held);
  }, 240_000);

  it("replaces the entry enplace wrote earlier for that path instead of leaving two", async () => {
    setup();
    await cmd("sync");
    expect(holds(repoCopy())).toBe(1);
    const outside = entry(repoCopy(), true);
    writeFileSync(config(), `${readFileSync(config(), "utf8")}\n${outside}`);

    const synced = await cmd("sync");
    const status = await cmd("status");

    expect(asks(synced, "hand_override_conflict")).toHaveLength(1);
    expect(asks(status, "hand_override_conflict")).toEqual(asks(synced, "hand_override_conflict"));
    expect(drift(status)).toEqual([]);
    expect(holds(repoCopy())).toBe(1);
    expect(readFileSync(config(), "utf8")).toContain(outside);
  }, 240_000);

  it("does not report the sync that writes the region as a failed render", async () => {
    setup();
    await cmd("sync");
    writeFileSync(config(), `${readFileSync(config(), "utf8")}\n${entry(repoCopy(), true)}`);

    const synced = (await cmd("sync")) as Json & { status: string; effect: { agent: string; state: string }[] };

    expect(asks(synced, "hand_override_conflict")).toHaveLength(1);
    // The write landed, so the sync still reports what it applied for Codex.
    expect(synced.effect.filter((e) => e.agent === "codex" && e.state === "applied")).not.toEqual([]);
    expect(synced.status).not.toBe("failed");
  }, 240_000);
});
