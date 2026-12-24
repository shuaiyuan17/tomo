import { afterAll, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { transcriptHoldsMessage } = await import("../src/agent/folded-steer.js");

/** Whether the CLI's transcript holds a folded steer (R3): the lines the CLI writes, and files it cannot read. */
const dir = mkdtempSync(join(tmpdir(), "folded-steer-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function transcript(name: string, lines: unknown[]): string {
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  return path;
}

const U = "5f0c3a1e-2b7d-4c55-9a51-0d6f3c2b9e11";

describe("transcriptHoldsMessage", () => {
  it("holds a message that began a turn (a user line with its uuid)", () => {
    expect(transcriptHoldsMessage(transcript("user", [{ type: "user", uuid: U, message: { content: "hi" } }]), U)).toBe(true);
  });

  it("holds a message folded in mid-turn (the queued_command attachment naming it)", () => {
    const path = transcript("attachment", [{ type: "attachment", attachment: { type: "queued_command", source_uuid: U, prompt: "s" } }]);
    expect(transcriptHoldsMessage(path, U)).toBe(true);
  });

  it("does not hold one only named elsewhere: a request blob carrying its text, a user line it is the parent of", () => {
    const path = transcript("elsewhere", [
      { type: "api-request-blob", body: `{"messages":[{"uuid":"${U}"}]}` },
      { type: "user", uuid: "other", parentUuid: U },
      { type: "attachment", attachment: { type: "queued_command", source_uuid: "other" } },
      // Another message's attachment, whose text happens to name this uuid.
      { type: "attachment", attachment: { type: "queued_command", source_uuid: "other", prompt: `see ${U}` } },
    ]);
    expect(transcriptHoldsMessage(path, U)).toBe(false);
  });

  it("skips a line it cannot parse and still finds the one that holds it", () => {
    const path = transcript("torn", [`{"type":"user","uuid":"${U}"`, { type: "user", uuid: U }]);
    expect(transcriptHoldsMessage(path, U)).toBe(true);
    expect(transcriptHoldsMessage(transcript("torn-only", [`{"type":"user","uuid":"${U}"`]), U)).toBe(false);
  });

  it("holds nothing with no uuid, or when the file is missing", () => {
    expect(transcriptHoldsMessage(transcript("no-uuid", [{ type: "user", uuid: U }]), undefined)).toBe(false);
    expect(transcriptHoldsMessage(join(dir, "missing.jsonl"), U)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("holds nothing when the file cannot be read (EACCES): the steer then runs on its own", () => {
    const path = transcript("unreadable", [{ type: "user", uuid: U }]);
    chmodSync(path, 0o000);
    try {
      expect(transcriptHoldsMessage(path, U)).toBe(false);
    } finally { chmodSync(path, 0o600); }
  });
});
