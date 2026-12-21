import { describe, expect, it } from "vitest";
import { renderBlock, renderResponseBlocks } from "../src/agent/block-render.js";
import { extractAttachments } from "../src/agent/text-utils.js";

describe("a cut-off (aborted) reply block", () => {
  it("gets the mark on a line of its own, so a closing attachment tag keeps its path", () => {
    const rendered = renderBlock({ type: "text", text: "Here it is\nMEDIA:/tmp/report.pdf", partial: true }, false);
    expect(rendered).toMatchObject({ kind: "ship", text: "Here it is\nMEDIA:/tmp/report.pdf\n…(reply cut off)" });
    expect(extractAttachments(rendered.kind === "ship" ? rendered.text : "", () => true).mediaPaths).toEqual(["/tmp/report.pdf"]);
  });

  it("drops a tag cut off before its path, so the mark is not taken for one", () => {
    const rendered = renderBlock({ type: "text", text: "Sending the file\nMEDIA:\nSTICKER:", partial: true }, false);
    expect(rendered).toMatchObject({ kind: "ship", text: "Sending the file\n…(reply cut off)" });
    expect(extractAttachments(rendered.kind === "ship" ? rendered.text : "", () => true).mediaPaths).toEqual([]);
  });

  it("is judged by the filters on the model's words: a cut-off NO_REPLY stays silent", () => {
    expect(renderBlock({ type: "text", text: "NO_REPLY", partial: true }, false).kind).toBe("no-reply");
    expect(renderResponseBlocks([{ type: "text", text: "NO_REPLY", partial: true }], false).text).toBe("NO_REPLY");
  });

  it("an ordinary block gets no mark", () => {
    expect(renderBlock({ type: "text", text: "Done." }, false)).toMatchObject({ kind: "ship", text: "Done." });
  });
});
