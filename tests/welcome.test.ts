import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { welcomeText } from "../src/cli/welcome.js";

// npm no longer runs install scripts by default, so the postinstall welcome
// never showed; a new install now hears it from the first `tomo` command.
describe("the welcome for a new install", () => {
  const argv = (...args: string[]) => ["node", "tomo", ...args];

  it("says to run tomo init when there is no config yet", () => {
    expect(welcomeText(argv("status"), false, true)).toContain("run `tomo init` first");
    expect(welcomeText(argv(), false, true)).toContain("run `tomo init` first");
  });

  it("stays quiet once set up, for init itself, for start (it says so), and for help/version", () => {
    expect(welcomeText(argv("status"), true, true)).toBeNull();
    for (const c of ["init", "start", "--help", "-V"]) expect(welcomeText(argv(c), false, true)).toBeNull();
  });

  it("stays quiet when stderr is not a terminal (scripts and agents parse it)", () => {
    expect(welcomeText(argv("status"), false, false)).toBeNull();
  });

  it("no longer relies on a postinstall script", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.postinstall).toBeUndefined();
  });
});
