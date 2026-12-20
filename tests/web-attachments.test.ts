import { describe, expect, it } from "vitest";
import { documentName, PREVIEW_LIMIT, previewKind, previewText, splitAttachments, splitMessage } from "../web/src/attachments.js";

const IMG = "/Users/x/.tomo/workspace/memory/incoming-images/2026-11-14/123533_imessage_any_-__abc12345.png";

describe("attachment markers", () => {
  it("an image marker becomes an image part; the text around it stays", () => {
    expect(splitAttachments(`[Sent an image, saved to: ${IMG}] looks like a long path`)).toEqual([
      { kind: "images", paths: [IMG], sticker: false, missing: 0, more: 0 },
      { kind: "text", text: "looks like a long path" },
    ]);
  });
  it("several images, one still downloading", () => {
    const [part] = splitAttachments(`[Sent 2 images, saved to: /a/1.png; 1 still downloading — will follow in a separate message once received]`);
    expect(part).toEqual({ kind: "images", paths: ["/a/1.png"], sticker: false, missing: 1, more: 0 });
  });
  it("stickers, documents and files", () => {
    expect(splitAttachments(`[Sent a sticker, saved to: /s/x.png; resend with STICKER:<saved path>]`)[0]).toMatchObject({ kind: "images", sticker: true, paths: ["/s/x.png"] });
    expect(splitAttachments(`see [Sent a document, saved to: /d/2026/report.pdf]`)).toEqual([
      { kind: "text", text: "see " }, { kind: "attachment", label: "Document", names: ["report.pdf"], files: [{ name: "report.pdf", path: "/d/2026/report.pdf" }] }]);
    expect(splitAttachments(`[Sent a file: notes.zip — saved to /f/notes.zip. Contents not attached to this message — open the path if you need them.]`)[0])
      .toMatchObject({ kind: "attachment", label: "File", names: ["notes.zip"] });
  });
  it("how a file opens, by its name: Markdown rendered, text as text, a PDF in the browser, the rest downloaded", () => {
    expect(["notes.md", "README.MARKDOWN"].map(previewKind)).toEqual(["markdown", "markdown"]);
    expect(["a.txt", "run.log", "data.csv", "x.json", "main.swift", "page.html", "Dockerfile", "Makefile", ".env.example"].map(previewKind)).toEqual(Array(9).fill("text"));
    expect(previewKind("report.PDF")).toBe("pdf");
    expect(["a.zip", "photo.heic", "notes", "md"].map(previewKind)).toEqual([undefined, undefined, undefined, undefined]);
  });
  it("a long text file shows its first PREVIEW_LIMIT bytes, a cut character dropped, and says it was cut", () => {
    expect(previewText(new TextEncoder().encode("# hi"))).toEqual({ text: "# hi", truncated: false });
    const long = new TextEncoder().encode("a".repeat(PREVIEW_LIMIT - 1) + "é" + "tail");
    const cut = previewText(long);
    expect(cut.truncated).toBe(true);
    expect(cut.text).toBe("a".repeat(PREVIEW_LIMIT - 1));
  });
  it("a Telegram document is named as it was sent, not as it was stored", () => {
    expect(documentName("083000_telegram_-100123_pdf00001_q3_report.pdf")).toBe("q3_report.pdf");
    expect(documentName("083000_telegram_42_abcd1234.pdf")).toBe("083000_telegram_42_abcd1234.pdf");
    expect(documentName("report.pdf")).toBe("report.pdf");
  });
  it("plain text is untouched (including line breaks)", () => {
    expect(splitAttachments("• one\n• two")).toEqual([{ kind: "text", text: "• one\n• two" }]);
    expect(splitAttachments("[Sent nothing]")).toEqual([{ kind: "text", text: "[Sent nothing]" }]);
  });
  it("shows at most 20 thumbnails per message and counts the rest", () => {
    const paths = Array.from({ length: 25 }, (_, i) => `/p/${i}.png`);
    const [part] = splitAttachments(`[Sent 30 images, saved to: ${paths.join(", ")}]`);
    expect(part).toMatchObject({ kind: "images", more: 10 });
    expect((part as { paths: string[] }).paths).toHaveLength(20);
    expect((part as { missing: number }).missing).toBe(0);
  });
});

describe("splitMessage", () => {
  it("MEDIA:web tokens become thumbnail rows between the text; gone ones are placeholders", () => {
    const id = "a".repeat(32);
    expect(splitMessage(`Look:\nMEDIA:web:${id}\nMEDIA:web:gone\nnice`)).toEqual([
      { kind: "text", text: "Look:" }, { kind: "sent", ids: [id, null] }, { kind: "text", text: "nice" }]);
    expect(splitMessage("plain text")).toEqual([{ kind: "text", text: "plain text" }]);
    expect(splitMessage("MEDIA:/tmp/raw-path.png")).toEqual([{ kind: "text", text: "MEDIA:/tmp/raw-path.png" }]);
  });
  it("MEDIA:web:file tokens become a row of file cards (name and size); pictures and files keep their own rows", () => {
    const a = "a".repeat(32), b = "b".repeat(32), c = "c".repeat(32);
    expect(splitMessage(`The review:\nMEDIA:web:file:${a}:1234:pr636-review.md\nMEDIA:web:file:${b}:9:notes.txt\nMEDIA:web:${c}\ndone`)).toEqual([
      { kind: "text", text: "The review:" },
      { kind: "sentFiles", files: [{ id: a, size: 1234, name: "pr636-review.md" }, { id: b, size: 9, name: "notes.txt" }] },
      { kind: "sent", ids: [c] }, { kind: "text", text: "done" }]);
    // A name outside the sanitised alphabet is not a token: it stays text.
    expect(splitMessage(`MEDIA:web:file:${a}:1:<b>.md`)[0]).toMatchObject({ kind: "text" });
  });
});
