// The pictures a model call on OpenCode is sent. That a real host lets a cut
// WebP through, and that the conversation goes on, is held by
// tests/opencode-session-contract.test.ts.
import { describe, expect, it } from "vitest";
import { withoutCutShortImages } from "../src/runtime/opencode/cut-short-images.js";
import { cutShort, PADDED_WEBP, WHOLE_PICTURES } from "./helpers/small-pictures.js";

const sent = (data: string, mediaType = "image/webp") => ({ id: "msg_1", role: "user", content: [{ type: "text", text: "look" }, { type: "media", media: { source: { type: "base64", data, mediaType } } }] });
const fromTool = (data: string, mime = "image/webp") => ({ role: "tool", content: [{ type: "tool-result", id: "call_1", name: "read", result: { type: "content", value: [{ type: "text", text: "a.webp" }, { type: "file", uri: `data:${mime};base64,${data}`, mime }] } }] });
const OMITTED = { type: "text", text: expect.stringContaining("image omitted") as string };

describe("pictures cut short", () => {
  it.each([0.2, 0.5, 0.95])("a WebP cut to %d of its bytes becomes a line saying so, in a message and in a tool result", (fraction) => {
    const cut = cutShort(WHOLE_PICTURES.webp, fraction);
    const messages = [sent(cut), fromTool(cut)];
    const before = structuredClone(messages);
    const [message, result] = withoutCutShortImages(messages);
    expect(message).toEqual({ id: "msg_1", role: "user", content: [{ type: "text", text: "look" }, OMITTED] });
    expect(result).toEqual({ role: "tool", content: [{ type: "tool-result", id: "call_1", name: "read", result: { type: "content", value: [{ type: "text", text: "a.webp" }, OMITTED] } }] });
    expect(messages).toEqual(before);
  });

  it("goes by the bytes, not the declared type", () => {
    const [message] = withoutCutShortImages([sent(cutShort(WHOLE_PICTURES.webp), "image/jpeg")]);
    expect(message).toMatchObject({ content: [{ text: "look" }, OMITTED] });
  });

  it("takes only the damaged picture of several", () => {
    const whole = sent(WHOLE_PICTURES.webp).content[1]!;
    const cut = sent(cutShort(WHOLE_PICTURES.webp)).content[1]!;
    expect(withoutCutShortImages([{ role: "user", content: [whole, cut, whole] }])).toEqual([{ role: "user", content: [whole, OMITTED, whole] }]);
  });

  it.each(Object.entries(WHOLE_PICTURES))("leaves a whole picture alone: %s", (_name, data) => {
    const messages = [sent(data), fromTool(data)];
    expect(withoutCutShortImages(messages)).toEqual(messages);
  });

  it("leaves alone a WebP that lacks only its last padding byte", () => {
    const bytes = Buffer.from(PADDED_WEBP, "base64");
    const messages = [sent(PADDED_WEBP), sent(bytes.subarray(0, -1).toString("base64"))];
    expect(withoutCutShortImages(messages)).toEqual(messages);
  });

  it("leaves everything it does not know as it is", () => {
    const messages = [null, "text", { role: "user", content: "hi" }, { role: "user", content: [null, { type: "media", media: null }, { type: "media", media: { source: { type: "url", url: "https://example.com/a.webp" } } }, { type: "file", uri: "https://example.com/a.webp" }, { type: "tool-result", result: { type: "text", value: "x" } }] }];
    expect(withoutCutShortImages(messages)).toEqual(messages);
  });
});
