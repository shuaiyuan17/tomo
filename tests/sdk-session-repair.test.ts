import { describe, expect, it, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repairSdkSessionFile } from "../src/sessions/repair.js";

const tmpDirs: string[] = [];

function tempSessionPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "tomo-sdk-repair-"));
  tmpDirs.push(dir);
  return join(dir, "session.jsonl");
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("repairSdkSessionFile", () => {
  it("removes empty text blocks when other content remains", () => {
    const path = tempSessionPath();
    writeFileSync(path, JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "" },
          { type: "text", text: "pong" },
        ],
      },
    }) + "\n");

    const result = repairSdkSessionFile(path);

    expect(result.repaired).toBe(true);
    expect(result.changedBlocks).toBe(1);
    expect(existsSync(`${path}.repair.bak`)).toBe(true);
    const [event] = readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(event.message.content).toEqual([{ type: "text", text: "pong" }]);
  });

  it("replaces all-empty text content with a non-empty placeholder", () => {
    const path = tempSessionPath();
    writeFileSync(path, JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "" }],
      },
    }) + "\n");

    const result = repairSdkSessionFile(path);

    expect(result.repaired).toBe(true);
    const [event] = readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(event.message.content[0].type).toBe("text");
    expect(event.message.content[0].text.length).toBeGreaterThan(0);
  });

  it("fills all-empty assistant text from Tomo transcript when timestamps match", () => {
    const path = tempSessionPath();
    writeFileSync(path, JSON.stringify({
      type: "assistant",
      timestamp: "2026-05-31T21:45:41.814Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "" }],
      },
    }) + "\n");

    const result = repairSdkSessionFile(path, [{
      role: "assistant",
      content: "real reply from tomo transcript",
      channel: "telegram",
      timestamp: Date.parse("2026-05-31T21:45:41.900Z"),
    }]);

    expect(result.repaired).toBe(true);
    expect(result.transcriptFilled).toBe(1);
    expect(result.placeholderFilled).toBe(0);
    const [event] = readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(event.message.content).toEqual([{ type: "text", text: "real reply from tomo transcript" }]);
  });

  it("matches multiple empty assistant events to transcript messages in order", () => {
    const path = tempSessionPath();
    writeFileSync(path, [
      {
        type: "assistant",
        timestamp: "2026-05-31T21:45:41.814Z",
        message: { role: "assistant", content: [{ type: "text", text: "" }] },
      },
      {
        type: "assistant",
        timestamp: "2026-05-31T21:45:59.046Z",
        message: { role: "assistant", content: [{ type: "text", text: "" }] },
      },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");

    const result = repairSdkSessionFile(path, [
      { role: "assistant", content: "first", channel: "telegram", timestamp: Date.parse("2026-05-31T21:45:42.000Z") },
      { role: "assistant", content: "second", channel: "telegram", timestamp: Date.parse("2026-05-31T21:45:59.200Z") },
    ]);

    expect(result.transcriptFilled).toBe(2);
    const events = readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events[0].message.content[0].text).toBe("first");
    expect(events[1].message.content[0].text).toBe("second");
  });

  it("does not let a preceding tool-use assistant event consume transcript text", () => {
    const path = tempSessionPath();
    writeFileSync(path, [
      {
        type: "assistant",
        timestamp: "2026-05-31T21:45:40.000Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_123", name: "Bash", input: { command: "date" } }],
        },
      },
      {
        type: "assistant",
        timestamp: "2026-05-31T21:45:41.814Z",
        message: { role: "assistant", content: [{ type: "text", text: "" }] },
      },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");

    const result = repairSdkSessionFile(path, [
      { role: "assistant", content: "THE REAL REPLY", channel: "telegram", timestamp: Date.parse("2026-05-31T21:45:41.900Z") },
    ]);

    expect(result.transcriptFilled).toBe(1);
    expect(result.placeholderFilled).toBe(0);
    const events = readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events[0].message.content[0].type).toBe("tool_use");
    expect(events[1].message.content).toEqual([{ type: "text", text: "THE REAL REPLY" }]);
  });

  it("does not consume transcript text when dropping empty text before tool_use", () => {
    const path = tempSessionPath();
    writeFileSync(path, [
      {
        type: "assistant",
        timestamp: "2026-05-31T21:45:40.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "" },
            { type: "tool_use", id: "toolu_123", name: "Bash", input: { command: "date" } },
          ],
        },
      },
      {
        type: "assistant",
        timestamp: "2026-05-31T21:45:41.814Z",
        message: { role: "assistant", content: [{ type: "text", text: "" }] },
      },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");

    const result = repairSdkSessionFile(path, [
      { role: "assistant", content: "THE REAL REPLY", channel: "telegram", timestamp: Date.parse("2026-05-31T21:45:41.900Z") },
    ]);

    expect(result.transcriptFilled).toBe(1);
    expect(result.placeholderFilled).toBe(0);
    const events = readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events[0].message.content).toEqual([
      { type: "tool_use", id: "toolu_123", name: "Bash", input: { command: "date" } },
    ]);
    expect(events[1].message.content).toEqual([{ type: "text", text: "THE REAL REPLY" }]);
  });

  it("repairs nested tool_result text content", () => {
    const path = tempSessionPath();
    writeFileSync(path, JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_123",
          content: [
            { type: "text", text: "" },
            { type: "text", text: "result" },
          ],
        }],
      },
    }) + "\n");

    const result = repairSdkSessionFile(path);

    expect(result.repaired).toBe(true);
    const [event] = readFileSync(path, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    expect(event.message.content[0].content).toEqual([{ type: "text", text: "result" }]);
  });

  // A rewriter keeps what it cannot parse: the line stays byte for byte where
  // it was, and the empty block beside it is still repaired.
  it("repairs a file with an unparseable line and keeps that line as it was", () => {
    const path = tempSessionPath();
    writeFileSync(path, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "" }] } })
      + "\n{ not json\n" + JSON.stringify({ type: "user", message: { role: "user", content: "after" } }) + "\n");

    const result = repairSdkSessionFile(path);

    expect(result.repaired).toBe(true);
    expect(result.error).toBeUndefined();
    const lines = readFileSync(path, "utf-8").split("\n");
    expect(lines[1]).toBe("{ not json");
    expect(JSON.parse(lines[0]!).message.content[0].text.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[2]!).message.content).toBe("after");
    expect(existsSync(`${path}.repair.bak`)).toBe(true);
  });

  it("refuses while the last line is still being written: file untouched, no backup", () => {
    const path = tempSessionPath();
    const original = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "" }] } }) + "\n{\"type\":\"user\",";
    writeFileSync(path, original);

    const result = repairSdkSessionFile(path);

    expect(result.repaired).toBe(false);
    expect(result.error).toMatch(/unfinished/);
    expect(readFileSync(path, "utf-8")).toBe(original);
    expect(existsSync(`${path}.repair.bak`)).toBe(false);
  });

  it("repairs a last line that is a whole record without its newline, and ends the file with one", () => {
    const path = tempSessionPath();
    const first = JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "hi" } });
    const last = { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "" }] } };
    writeFileSync(path, `${first}\n${JSON.stringify(last)}`);

    const result = repairSdkSessionFile(path);

    expect(result).toMatchObject({ repaired: true, changedBlocks: 1 });
    expect(result.error).toBeUndefined();
    const lines = readFileSync(path, "utf-8").split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(first);
    expect(JSON.parse(lines[1]!)).toMatchObject({ uuid: "a1", message: { content: [{ type: "text", text: "[empty text block repaired by Tomo]" }] } });
    expect(lines[2]).toBe("");
  });

  it("repairs a file that is one whole record without its newline", () => {
    const path = tempSessionPath();
    writeFileSync(path, JSON.stringify({ type: "assistant", uuid: "a1", message: { role: "assistant", content: "" } }));

    const result = repairSdkSessionFile(path);

    expect(result.repaired).toBe(true);
    expect(readFileSync(path, "utf-8")).toMatch(/"uuid":"a1".*\n$/);
  });

  it("refuses a last line that parses as JSON but not as a record (a number may still be growing)", () => {
    const path = tempSessionPath();
    const original = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "" }] } }) + "\n12";
    writeFileSync(path, original);

    const result = repairSdkSessionFile(path);

    expect(result.error).toMatch(/unfinished/);
    expect(readFileSync(path, "utf-8")).toBe(original);
  });

  it("leaves a file with nothing to repair alone: not rewritten, no backup", () => {
    const path = tempSessionPath();
    // Spacing JSON.stringify would not write: a rewrite would show.
    const original = '{ "type": "assistant", "message": { "role": "assistant", "content": [{ "type": "text", "text": "pong" }] } }\n\n';
    writeFileSync(path, original);

    const result = repairSdkSessionFile(path);

    expect(result).toMatchObject({ repaired: false, changedEvents: 0, changedBlocks: 0 });
    expect(result.error).toBeUndefined();
    expect(readFileSync(path, "utf-8")).toBe(original);
    expect(existsSync(`${path}.repair.bak`)).toBe(false);
  });

  it("returns an unrepaired result for a missing or blank file", () => {
    const missing = tempSessionPath();
    expect(repairSdkSessionFile(missing)).toMatchObject({ repaired: false, changedBlocks: 0 });
    expect(existsSync(missing)).toBe(false);

    const blank = tempSessionPath();
    writeFileSync(blank, "  \n");
    expect(repairSdkSessionFile(blank)).toMatchObject({ repaired: false, changedBlocks: 0 });
    expect(readFileSync(blank, "utf-8")).toBe("  \n");
  });
});
