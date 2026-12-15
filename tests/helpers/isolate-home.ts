import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { takeSlot } from "./slots.js";

// Tests that forget to fake HOME, or whose body outlives its afterEach restore, land here instead of the real home.
const home = realpathSync(mkdtempSync(join(tmpdir(), "enplace-home-")));
writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = enplace test\n\temail = test@example.com\n");
// Git for Windows ships a system gitconfig with core.autocrlf=true, which a faked HOME does not hide.
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1" });
afterAll(() => rmSync(home, { recursive: true, force: true }));

const release = await takeSlot();
afterAll(release);
process.env.ENPLACE_DELETE_SETTLE_MS = "0";
