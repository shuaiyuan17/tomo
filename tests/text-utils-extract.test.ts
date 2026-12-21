import { describe, expect, it } from "vitest";
import { extractAttachments, isSilentReply } from "../src/agent/text-utils.js";

// The whole-reply silence check and the MEDIA:/STICKER: tag extraction from
// src/agent/text-utils.ts. The trailing-line NO_REPLY rule per block is in
// tests/text-utils.test.ts.

describe("isSilentReply", () => {
  it("detects NO_REPLY", () => {
    expect(isSilentReply("NO_REPLY")).toBe(true);
  });

  it("detects with whitespace", () => {
    expect(isSilentReply("  NO_REPLY  ")).toBe(true);
    expect(isSilentReply("\nNO_REPLY\n")).toBe(true);
  });

  it("case insensitive", () => {
    expect(isSilentReply("no_reply")).toBe(true);
    expect(isSilentReply("No_Reply")).toBe(true);
  });

  it("rejects messages with content", () => {
    expect(isSilentReply("Here is a response. NO_REPLY")).toBe(false);
    expect(isSilentReply("NO_REPLY but also this")).toBe(false);
    expect(isSilentReply("hello")).toBe(false);
  });

  it("rejects empty string", () => {
    expect(isSilentReply("")).toBe(false);
  });
});

// Everything is judged structurally here (`() => true`); whether the file must
// exist, and what stays text, is tests/attachment-tags.test.ts.
const any = () => true;

describe("extractAttachments: media", () => {
  it("extracts a media path on its own line", () => {
    const { cleanText, mediaPaths } = extractAttachments('Here is the image\nMEDIA: "/tmp/photo.png"', any);
    expect(mediaPaths).toEqual(["/tmp/photo.png"]);
    expect(cleanText).toBe("Here is the image");
  });

  it("extracts multiple media paths", () => {
    const { cleanText, mediaPaths } = extractAttachments(
      'First image\nMEDIA: "/tmp/a.png"\nSecond image\nMEDIA: "/tmp/b.jpg"', any,
    );
    expect(mediaPaths).toEqual(["/tmp/a.png", "/tmp/b.jpg"]);
    expect(cleanText).toBe("First image\nSecond image");
  });

  it("handles unquoted paths", () => {
    expect(extractAttachments("MEDIA: /tmp/photo.png", any).mediaPaths).toEqual(["/tmp/photo.png"]);
  });

  it("handles quoted paths with spaces, and text after the tag stays on its line", () => {
    const { cleanText, mediaPaths } = extractAttachments('MEDIA:"/tmp/my photo.png" here it is', any);
    expect(mediaPaths).toEqual(["/tmp/my photo.png"]);
    expect(cleanText).toBe("here it is");
  });

  it("returns empty array when no media", () => {
    const { cleanText, mediaPaths } = extractAttachments("Just a normal message", any);
    expect(mediaPaths).toEqual([]);
    expect(cleanText).toBe("Just a normal message");
  });

  it("handles empty string", () => {
    const { cleanText, mediaPaths } = extractAttachments("", any);
    expect(mediaPaths).toEqual([]);
    expect(cleanText).toBe("");
  });
});

describe("extractAttachments", () => {
  it("extracts sticker file ids and strips tags from text", () => {
    const { cleanText, mediaPaths, stickerIds } = extractAttachments("here\nSTICKER:CAACAgQAAxkBAAE123\nok", any);
    expect(cleanText).toBe("here\nok");
    expect(mediaPaths).toEqual([]);
    expect(stickerIds).toEqual(["CAACAgQAAxkBAAE123"]);
  });

  it("extracts media and sticker tags together", () => {
    const { cleanText, mediaPaths, stickerIds } = extractAttachments('Look\nMEDIA:"/tmp/a.png"\n  STICKER:"CAAC-123"', any);
    expect(cleanText).toBe("Look");
    expect(mediaPaths).toEqual(["/tmp/a.png"]);
    expect(stickerIds).toEqual(["CAAC-123"]);
  });
});
