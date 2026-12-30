import { describe, expect, it } from "vitest";
import type { WebRequest } from "../src/web/protocol.js";
import { captureSend, takeSent, addFiles, attachmentLabel, canSendWith, dragHasFiles, imageFiles, MAX_ATTACHMENTS, uploadIds, noteText, type Attachment } from "../web/src/uploads.js";
import { dismissAfterAcceptedSend, pendingUserMessages, resendAfterDraftChange } from "../web/src/pending.js";

describe("composer attachments", () => {
  const file = (name: string, type: string, size = 10) => ({ name, type, size }) as File;
  const item = (key: string, status: Attachment["status"], uploadId?: string): Attachment => ({ key, home: "owner", file: file(`${key}.png`, "image/png"), preview: "", status, progress: 0.5, uploadId });
  it("paste and drop take image files only — text items paste as usual", () => {
    const png = file("shot.png", "image/png");
    const items = [{ kind: "string", type: "text/plain", getAsFile: () => null }, { kind: "file", type: "image/png", getAsFile: () => png },
      { kind: "file", type: "application/pdf", getAsFile: () => file("a.pdf", "application/pdf") }];
    expect(imageFiles(items)).toEqual([png]);
    expect(imageFiles([{ kind: "string", type: "text/plain", getAsFile: () => null }])).toEqual([]);
    expect(imageFiles([{ kind: "file", type: "", getAsFile: () => file("IMG_1.HEIC", "") }])).toHaveLength(1);
    expect(dragHasFiles(["Files"])).toBe(true);
    expect(dragHasFiles(["text/plain", "text/uri-list"])).toBe(false);
  });
  it("limits: 6 images, 20 MB each, images only — with a note", () => {
    let n = 0;
    const make = (f: File): Attachment => ({ key: `k${n++}`, home: "owner", file: f, preview: "", status: "uploading", progress: 0 });
    const many = Array.from({ length: 8 }, (_, i) => file(`${i}.png`, "image/png"));
    const out = addFiles([], [...many, file("big.jpg", "image/jpeg", 21 * 1024 * 1024), file("x.svg", "image/svg+xml")], make);
    expect(out.next).toHaveLength(MAX_ATTACHMENTS);
    expect(noteText(out.note)).toContain("Up to 6");
    expect(noteText(out.note)).toContain("20 MB");
    expect(noteText(out.note)).toContain("Only PNG");
  });
  it("a send takes only what it captured: an image pasted while it was sending stays", () => {
    const before = [item("a", "done", "u1"), item("b", "done", "u2")];
    const captured = captureSend([...before, item("c", "uploading")]);
    expect(captured).toEqual({ keys: ["a", "b"], ids: ["u1", "u2"], files: [], refiled: [] });
    const now = [...before, item("c", "uploading"), item("d", "done", "u4")];
    const { taken, kept } = takeSent(now, captured.keys);
    expect(taken.map((i) => i.key)).toEqual(["a", "b"]);
    expect(kept.map((i) => i.key)).toEqual(["c", "d"]);
  });
  it("an image-only resend is recognised by its re-attached images, and its empty draft does not cancel it", () => {
    const resend = { requestId: "r1", original: "", imageKeys: ["k1"] };
    expect(resendAfterDraftChange(resend, "")).toBe(resend);
    expect(dismissAfterAcceptedSend(resend, "", ["k1", "k9"])).toBe("r1");
    expect(dismissAfterAcceptedSend(resend, "", ["k9"])).toBeNull();
    expect(dismissAfterAcceptedSend({ requestId: "r2", original: "" }, "", ["k1"])).toBeNull();
    expect(resendAfterDraftChange({ requestId: "r3", original: "hi" }, "")).toBeNull();
  });
  it("sending waits for uploads; an image alone may be sent", () => {
    expect(canSendWith("", [])).toBe(false);
    expect(canSendWith("hi", [])).toBe(true);
    expect(canSendWith("", [item("a", "done", "u1")])).toBe(true);
    expect(canSendWith("hi", [item("a", "uploading")])).toBe(false);
    expect(canSendWith("hi", [item("a", "failed")])).toBe(false);
    expect(uploadIds([item("a", "done", "u1"), item("b", "done", "u2")])).toEqual(["u1", "u2"]);
    expect(attachmentLabel(item("a", "uploading"), 0)).toBe("a.png, uploading 50%");
    expect(attachmentLabel(item("a", "failed"), 0)).toBe("a.png, upload failed");
  });
  it("an interrupted image-only request, as a restart restores it, still shows as a pending bubble", () => {
    const restored: WebRequest = { requestId: "r", state: "interrupted", sessionId: "s", text: "", images: ["/tmp/a.png"] };
    expect(pendingUserMessages([restored], { messages: [], nextCursor: null }, "s")).toHaveLength(1);
  });
});
