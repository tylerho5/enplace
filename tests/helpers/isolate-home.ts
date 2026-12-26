import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll } from "vitest";
import { gitBin } from "../../src/git.js";
import { fastConfigEnv, fastConfigText } from "./git.js";
import { takeSlot } from "./slots.js";

// A spawn of macOS's /usr/bin/git costs three times one of the binary it resolves to, and the suite starts
// tens of thousands of them. Putting the real binary's folder first means every spawn in the suite, and in
// the CLI a test starts, skips the shim.
const real = gitBin();
if (real !== "git") process.env.PATH = `${dirname(real)}${delimiter}${process.env.PATH ?? ""}`;

// Tests that forget to fake HOME, or whose body outlives its afterEach restore, land here instead of the real home.
const home = realpathSync(mkdtempSync(join(tmpdir(), "enplace-home-")));
writeFileSync(join(home, ".gitconfig"), `[user]\n\tname = enplace test\n\temail = test@example.com\n${fastConfigText()}`);
// Git for Windows ships a system gitconfig with core.autocrlf=true, which a faked HOME does not hide.
// The fast config rides in the environment so it survives a test replacing GIT_CONFIG_GLOBAL with its own home.
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1" }, fastConfigEnv());
afterAll(() => rmSync(home, { recursive: true, force: true }));

const release = await takeSlot();
afterAll(release);
process.env.ENPLACE_DELETE_SETTLE_MS = "0";
