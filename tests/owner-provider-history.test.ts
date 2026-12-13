import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OwnerProviderHistory } from "../src/agent/owner-provider-history.js";

const key = "dm:test01";
let dir: string;
let history: OwnerProviderHistory;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-owner-handoff-"));
  history = new OwnerProviderHistory(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const stateDir = () => join(dir, "provider-handoffs");
const stateFile = () => join(stateDir(), readdirSync(stateDir())[0]);

describe("visible owner-to-provider handoffs", () => {
  it("starts empty regardless of old transcripts; survives a restart with private file permissions", () => {
    writeFileSync(join(dir, "dm_test01.jsonl"), '{"role":"user","content":"a group summon"}\n');
    expect(history.read(key)).toEqual([]);
    history.record(key, "codex", "Where did we stop?", "The test run finished.");
    expect(new OwnerProviderHistory(dir).read(key)).toEqual([{ provider: "codex", input: "Where did we stop?", answer: "The test run finished." }]);
    expect(statSync(stateDir()).mode & 0o777).toBe(0o700);
    expect(statSync(stateFile()).mode & 0o777).toBe(0o600);
  });

  it("keeps the latest eight and caps each text without breaking a supplementary character", () => {
    for (let i = 0; i < 9; i++) history.record(key, "claude", String(i), "done");
    const text = "a".repeat(4094) + "😀" + "z".repeat(9000);
    history.record(key, "codex", text, text);
    const rows = history.read(key);
    expect(rows).toHaveLength(8);
    expect(rows[0].input).toBe("2");
    expect(rows.at(-1)?.input).toBe("a".repeat(4094) + "…");
    expect(rows.at(-1)?.answer).toBe(rows.at(-1)?.input);
  });

  it("isolates owners with similar path spellings and refuses other audiences", () => {
    const other = "dm:test02";
    history.record(key, "codex", "one", "one answer");
    history.record(other, "claude", "two", "two answer");
    expect(history.read(other).map((r) => r.input)).toEqual(["two"]);
    expect(history.read(key).map((r) => r.input)).toEqual(["one"]);
    expect(readdirSync(stateDir())).toHaveLength(2);
    for (const foreign of ["telegram:-10001", "task:s1", "dm:"]) {
      expect(() => history.read(foreign)).toThrow();
      expect(() => history.record(foreign, "claude", "wrong", "wrong")).toThrow();
    }
    history.clear(key);
    expect(history.read(other)).toHaveLength(1);
  });

  it("refuses corrupt or mismatched state and does not replace it on an append or rewind", () => {
    history.record(key, "claude", "new", "answer");
    const file = stateFile();
    for (const bad of ["{private text", JSON.stringify({ version: 1, sessionKey: "dm:someone-else", exchanges: [] }),
      JSON.stringify({ version: 1, sessionKey: key, exchanges: [{ provider: "invalid", input: "", answer: "" }] })]) {
      writeFileSync(file, bad);
      expect(() => history.read(key)).toThrow("Could not read the private subscription handoff history");
      expect(() => history.record(key, "claude", "hi", "again")).toThrow();
      expect(() => history.rewind(key, 1)).toThrow();
      expect(readFileSync(file, "utf8")).toBe(bad);
    }
    history.clear(key);
    expect(history.read(key)).toEqual([]);
    mkdirSync(file);
    expect(() => history.read(key)).toThrow();
  });

  it("matches /new and /rewind, including more turns than the bounded copy retains", () => {
    history.clear(key);
    history.rewind(key, 2);
    expect(readdirSync(dir)).toEqual([]);
    for (let i = 0; i < 4; i++) history.record(key, "claude", String(i), "answer");
    history.rewind(key, 0);
    expect(history.read(key)).toHaveLength(4);
    expect(() => history.rewind(key, -1)).toThrow();
    history.rewind(key, 2);
    expect(history.read(key).map((r) => r.input)).toEqual(["0", "1"]);
    history.rewind(key, 3);
    expect(history.read(key)).toEqual([]);
    history.record(key, "codex", "fresh", "answer");
    history.clear(key);
    expect(new OwnerProviderHistory(dir).read(key)).toEqual([]);
  });
});
