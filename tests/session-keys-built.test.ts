import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { dmSessionKeyForIdentity, rawSessionKey, spaceSessionKey, taskSessionKey } from "../src/sessions/keys.js";

// Root AGENTS.md: never build a session key by hand. Every one comes from
// src/sessions/keys.ts, so a change of shape or case is made in one place.

const SRC = join(import.meta.dirname, "..", "src");
const KEYS_MODULE = join(SRC, "sessions", "keys.ts");

/** A template that builds a key: `dm:${…}`, `task:${…}`, `space:${…}`, or `${<channel…>}:${…}`. */
const HAND_BUILT = [
  /`(?:dm|task|space):\$\{/,
  /["'](?:dm|task|space):["']\s*\+/,
  /`\$\{[^}]*[cC]hannel[^}]*\}:\$\{[^}]+\}`/,
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

it("no module outside src/sessions/keys.ts builds a session key by hand", () => {
  const found: string[] = [];
  for (const file of sourceFiles(SRC)) {
    if (file === KEYS_MODULE) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (HAND_BUILT.some((re) => re.test(line))) found.push(`${relative(SRC, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  expect(found, "build it with rawSessionKey, dmSessionKeyForIdentity, taskSessionKey or spaceSessionKey (src/sessions/keys.ts)").toEqual([]);
});

it("the builders make the keys as the rest of Tomo reads them", () => {
  expect(rawSessionKey("telegram", "-100123")).toBe("telegram:-100123");
  expect(rawSessionKey("imessage", "any;+;chat42")).toBe("imessage:any;+;chat42");
  expect(dmSessionKeyForIdentity("alex")).toBe("dm:alex");
  expect(taskSessionKey("s3")).toBe("task:s3");
  expect(spaceSessionKey("c2")).toBe("space:c2");
});
