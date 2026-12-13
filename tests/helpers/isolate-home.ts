import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { fastConfigEnv, fastConfigText } from "./git.js";

// Tests that forget to fake HOME, or whose body outlives its afterEach restore, land here instead of the real home.
const home = realpathSync(mkdtempSync(join(tmpdir(), "enplace-home-")));
writeFileSync(join(home, ".gitconfig"), `[user]\n\tname = enplace test\n\temail = test@example.com\n${fastConfigText()}`);
// Git for Windows ships a system gitconfig with core.autocrlf=true, which a faked HOME does not hide.
// The fast config rides in the environment so it survives a test replacing GIT_CONFIG_GLOBAL with its own home.
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1" }, fastConfigEnv());
afterAll(() => rmSync(home, { recursive: true, force: true }));
