import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { NAME } from "../src/name.js";
import { SecretLocked } from "../src/secrets.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";

const POLICY = `[mcp.weather]
command = "weather-mcp"
env     = ["WEATHER_TOKEN"]

[mcp.ledger]
url   = "https://ledger.example.com/mcp"
oauth = { client_id = "abc", client_secret = "LEDGER_CLIENT_SECRET" }
${BASE_POLICY}`;
const VALUE = "s3cret-value";

let fx: Fixture;
afterEach(() => fx?.restore());

function store(initial: Record<string, string> = {}, fail?: Error, unreadable: boolean | Error = false) {
  const vault = new Map(Object.entries(initial));
  const deps = {
    getSecret: async (n: string) => {
      if (unreadable) throw unreadable === true ? new Error("locked") : unreadable;
      return vault.get(n) ?? null;
    },
    setSecret: async (n: string, v: string) => {
      if (fail) throw fail;
      vault.set(n, v);
    },
  };
  return { vault, deps };
}

async function secretSet(args: string[], stdin: string | undefined, initial: Record<string, string> = {}, fail?: Error, unreadable: boolean | Error = false) {
  fx = setupCli(POLICY);
  const s = store(initial, fail, unreadable);
  const out = await run(["secret", "set", ...args, "--json"], { ...fx.deps, ...s.deps, stdin });
  return { ...out, json: JSON.parse(out.stdout), vault: s.vault };
}

describe("secret set", () => {
  it.each([["an env name", "WEATHER_TOKEN", "mcp:weather"], ["an oauth client secret", "LEDGER_CLIENT_SECRET", "mcp:ledger"]])(
    "stores %s from stdin, dropping the trailing newline, and never prints the value",
    async (_label, name, server) => {
      const out = await secretSet([name], `${VALUE}\n`);
      expect(out.code).toBe(0);
      expect(out.json.status).toBe("applied");
      expect(out.vault.get(name)).toBe(VALUE);
      expect(out.stdout + out.stderr).not.toContain(VALUE);
      const text = await run(["secret", "set", name], { ...fx.deps, ...store().deps, stdin: VALUE });
      expect(text.stdout).toContain(server);
      expect(text.stdout + text.stderr).not.toContain(VALUE);
    },
  );

  it("refuses a name the policy does not read and suggests the closest one", async () => {
    const out = await secretSet(["WEATHER_TOKN"], VALUE);
    expect(out.code).toBe(2);
    expect(out.json.needs_you[0].reason_code).toBe("unknown_credential");
    expect(out.stdout).toContain("WEATHER_TOKEN");
    expect(out.vault.size).toBe(0);
  });

  it.each(["WEATHER_TOKEN -w x", "1TOKEN", "A\nB", "a\"b"])("refuses %j as a credential name before reading anything", async (name) => {
    const out = await secretSet([name], VALUE);
    expect(out.code).toBe(2);
    expect(out.json.needs_you[0].reason_code).toBe("usage");
    expect(out.vault.size).toBe(0);
  });

  it("refuses an empty value", async () => {
    const out = await secretSet(["WEATHER_TOKEN"], "\n");
    expect(out.json.needs_you[0].reason_code).toBe("secret_empty");
    expect(out.vault.size).toBe(0);
  });

  it("plans a replacement of a different stored value and replaces it only with --yes", async () => {
    const planned = await secretSet(["WEATHER_TOKEN"], VALUE, { WEATHER_TOKEN: "old" });
    expect([planned.code, planned.json.status, planned.vault.get("WEATHER_TOKEN")]).toEqual([2, "planned", "old"]);
    expect(planned.stdout).not.toContain("old\"");
    const applied = await secretSet(["WEATHER_TOKEN", "--yes"], VALUE, { WEATHER_TOKEN: "old" });
    expect([applied.json.status, applied.json.changed[0].operation, applied.vault.get("WEATHER_TOKEN")]).toEqual(["applied", "replace_secret", VALUE]);
  });

  it("treats a store it cannot read as holding a value, so storing needs --yes", async () => {
    const out = await secretSet(["WEATHER_TOKEN"], VALUE, {}, undefined, true);
    expect([out.json.status, out.json.unchanged[0].reason_code, out.vault.size]).toEqual(["planned", "secret_unreadable", 0]);
  });

  it("refuses to store, even with --yes, when a locked keychain holds the name", async () => {
    const out = await secretSet(["WEATHER_TOKEN", "--yes"], VALUE, {}, undefined, new SecretLocked("WEATHER_TOKEN", "the macOS keychain"));
    expect([out.json.status, out.json.needs_you[0].reason_code, out.vault.size]).toEqual(["refused", "credential_unreadable", 0]);
    expect(out.json.next[0]).toContain("security unlock-keychain");
  });

  it("reports no change when the stored value already matches", async () => {
    const out = await secretSet(["WEATHER_TOKEN"], VALUE, { WEATHER_TOKEN: VALUE });
    expect([out.code, out.json.status]).toEqual([0, "no_change"]);
  });

  it("dry run reads and stores nothing", async () => {
    const out = await secretSet(["WEATHER_TOKEN", "--dry-run"], undefined);
    expect([out.code, out.json.status, out.vault.size]).toEqual([0, "planned", 0]);
  });

  it("keeps the value out of the output when the credential store fails with it in the message", async () => {
    const out = await secretSet(["WEATHER_TOKEN"], VALUE, {}, new Error(`store rejected ${VALUE}`));
    expect(out.json.needs_you[0].reason_code).toBe("secret_store_failed");
    expect(out.stdout).not.toContain(VALUE);
  });

  // Sync's capture stores credentials under the lock; a store written outside it can drop the other writer's key.
  it("waits for the sync lock before storing", async () => {
    fx = setupCli(POLICY);
    const s = store();
    writeFileSync(join(fx.home, ".config", NAME, "sync.lock"), JSON.stringify({ pid: 1, host: "x", at: Date.now(), owner: "other" }));
    const out = await run(["secret", "set", "WEATHER_TOKEN", "--json"], { ...fx.deps, ...s.deps, stdin: VALUE, lockWaitMs: 300 });
    expect(s.vault.has("WEATHER_TOKEN")).toBe(false);
    expect(JSON.parse(out.stdout).needs_you[0].reason_code).toBe("sync_busy");
    expect(JSON.stringify(JSON.parse(out.stdout).unchanged)).toContain("The credential was not stored");
  });
});
