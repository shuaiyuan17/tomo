import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { nameDenyRules, type DeniedName } from "../src/agent/sandbox-names.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { sandboxRunsHere } from "./helpers/sandbox-exec.js";

// The sandbox rules for thousands of names (src/agent/sandbox-names.ts): whatever
// form they take to fit, every name, and every folder on the way, is denied.
// What the kernel makes of them: tests/group-cloned-repos.test.ts.

const WS = "/Users/x/.tomo/work (a)";
const literal = (path: string) => `"${path}"`;

/** Does any of `rules` match `path`? They use what profile and JavaScript regexes share. */
function denies(rules: string[], path: string): boolean {
  return rules.some((rule) => {
    const [, base, filters] = /^\(deny file-write\* \(require-all \(subpath "([^"]*)"\) (.*)\)\)$/s.exec(rule)!;
    if (path !== base && !path.startsWith(base === "/" ? "/" : `${base}/`)) return false;
    // All of the filters, one of those in a (require-any …): in that order, a regex followed by `)` being the last of its group.
    let [all, some, inAny] = [true, false, false];
    for (const part of filters!.matchAll(/\(require-any |\(regex #"(.*?)"\)/gs)) {
      if (part[1] === undefined) { inAny = true; continue; }
      some ||= new RegExp(part[1]).test(path);
      if (inAny && filters![part.index + part[0].length] !== ")") continue;
      all &&= some;
      [some, inAny] = [false, false];
    }
    return all;
  });
}
const strings = (rules: string[]) => rules.flatMap((rule) => [...rule.matchAll(/#"(.*?)"\)/gs)].map(([, s]) => s!));
/** Letters that share no beginnings: what costs a profile most. */
const word = (seed: number) => [...createHash("sha256").update(String(seed)).digest()].slice(0, 11).map((byte) => String.fromCharCode(97 + (byte % 26))).join("");
const many = (count: number, folders: number): DeniedName[] => Array.from({ length: count }, (_, i) => ({ dir: `${WS}/tmp/clones/p${i % folders}`, below: i % 3 === 0 ? `${word(i)}/${word(i + 1)}.md` : word(i) }));

describe("nameDenyRules", () => {
  it("a few names: those, in any case, and the folders on the way, exactly", () => {
    const rules = nameDenyRules([{ dir: `${WS}/notes`, below: "Plan.md" }, { dir: WS, below: "later/new.md" }, { dir: "/opt", below: "x" }], [WS], literal)!;
    for (const path of [`${WS}/notes/Plan.md`, `${WS}/notes/PLAN.MD`, `${WS}/later/new.md`, `${WS}/LATER/NEW.md`, `${WS}/later`, `${WS}/notes`, WS, "/opt/x", "/opt"]) expect(denies(rules, path), path).toBe(true);
    for (const path of [`${WS}/notes/plan.mdx`, `${WS}/notes/planxmd`, `${WS}/notes/plan.md/a`, `${WS}/later/other.md`, `${WS}/new.md`, `${WS}/NOTES`, `${WS}/other`, "/opt/y"]) expect(denies(rules, path), path).toBe(false);
  });

  it.each([[200, 20], [3000, 380], [9000, 380], [20_000, 1900]])("%i names in %i folders: each denied whatever form fits, in strings a profile takes", (count, folders) => {
    const names = many(count, folders);
    const rules = nameDenyRules(names, [WS], literal)!;
    expect(rules).not.toBeNull();
    expect(Math.max(...strings(rules).map((s) => Buffer.byteLength(s)))).toBeLessThan(1000);
    const step = Math.ceil(count / 150);
    for (let i = 0; i < count; i += step) {
      const { dir, below } = names[i]!;
      for (const path of [`${dir}/${below}`, `${dir}/${below.toUpperCase()}`, `${dir}/${below.split("/")[0]}`, dir, `${WS}/tmp/clones`, `${WS}/tmp`]) if (!denies(rules, path)) expect.fail(`not denied: ${path}`);
    }
    // Never a folder that names nothing, nor what is written deeper in one that does.
    for (const path of [`${WS}/tmp/clones/other/${names[1]!.below}`, `${WS}/${names[1]!.below}`, `${WS}/tmp/clones/p1/src/lib/deep/a.ts`]) expect(denies(rules, path), path).toBe(false);
  }, 60_000);

  it("a name too long for one string is denied by how it begins", () => {
    const long = { dir: WS, below: "q".repeat(250) + "/" + "字".repeat(80) };
    const rules = nameDenyRules([long], [WS], literal)!;
    expect(Math.max(...strings(rules).map((s) => Buffer.byteLength(s)))).toBeLessThan(1000);
    expect(denies(rules, `${long.dir}/${long.below}`)).toBe(true);
  });

  it.skipIf(!sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH))("the kernel takes the largest set told, and one of each form on the way", () => {
    for (const [count, folders] of [[1000, 100], [3000, 380], [9000, 380], [20_000, 1900]] as const) {
      const profile = `(version 1)(allow default)${nameDenyRules(many(count, folders), [WS], literal)!.join("")}`;
      const r = spawnSync(SANDBOX_EXEC_PATH, ["-p", profile, "/usr/bin/true"], { encoding: "utf8" });
      expect(r.stderr, `${count} names`).toBe("");
      expect(r.status, `${count} names`).toBe(0);
    }
  }, 60_000);
});
