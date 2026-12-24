import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImsgAttachmentIntake, type LoadedAttachments } from "../src/channels/imsg-inbound-attachments.js";
import { NULL_ATTACHMENT_LOOKUP } from "../src/channels/imsg-attachment-lookup.js";
import { MAX_DOCUMENT_BYTES } from "../src/channels/documentStore.js";
import { log } from "../src/logger.js";
import { PNG_BYTES } from "./helpers/fake-imsg.js";
import { policy } from "./imsg-storage-policy.js";

// ImsgAttachmentIntake.loadAttachments on its own: which list each attachment
// lands in, for the cases the channel tests do not reach.
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-imsg-load-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

function intake(fileStore = true): ImsgAttachmentIntake {
  return new ImsgAttachmentIntake({
    imageStoreBaseDir: join(dir, "images"),
    ...(fileStore ? { fileStoreBaseDir: join(dir, "files") } : {}),
    attachmentLookup: NULL_ATTACHMENT_LOOKUP,
    storagePolicy: policy(),
    cloneFile: async () => false,
    convertHeic: async () => null,
    audioArrivalWaitMs: 0,
  }, { handlers: [], isStopping: () => false, appendToWatchChain: async () => {} });
}
const put = (name: string, bytes: Buffer | string) => { const path = join(dir, "in", name); mkdirSync(join(dir, "in"), { recursive: true }); writeFileSync(path, bytes); return path; };
/** Where each attachment went, by its transfer_name or path, and the file notices without the store's paths. */
const sorted = (loaded: LoadedAttachments) => {
  const name = (a: Record<string, unknown>) => String(a.transfer_name ?? a.original_path ?? "?");
  return {
    images: loaded.images.length,
    documents: loaded.documents.map((d) => d.filename),
    files: loaded.files.map((f) => ({ filename: f.filename, status: f.status, byteSize: f.byteSize })),
    deferred: loaded.deferred.map(name),
    failed: loaded.failed.map(name),
    oversized: loaded.oversized.map(name),
  };
};

describe("loadAttachments", () => {
  it("skips a link-preview payload, and takes a file marked missing once it is rechecked", async () => {
    const png = put("a.png", PNG_BYTES);
    const atts = [
      { uti: "com.apple.messages.MSMessageExtensionBalloonPlugin", transfer_name: "preview.pluginPayloadAttachment", original_path: put("p.pluginPayloadAttachment", "x") },
      { transfer_name: "a.png", mime_type: "image/png", original_path: png, missing: true },
    ];
    expect(sorted(await intake().loadAttachments(atts, "chat"))).toMatchObject({ images: 0, deferred: ["a.png"], files: [] });
    expect(sorted(await intake().loadAttachments(atts, "chat", { recheck: true }))).toMatchObject({ images: 1, deferred: [], files: [] });
  });

  it("names a document by its file when it has no transfer name", async () => {
    const pdf = put("report.pdf", "%PDF-1.4\n%\n");
    const loaded = await intake().loadAttachments([{ mime_type: "application/pdf", original_path: pdf }], "chat");
    expect(sorted(loaded).documents).toEqual(["report.pdf"]);
  });

  it("files a document declared too large (once rechecked: it is short of that size), named by its file, and keeps it", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const pdf = put("big.pdf", "%PDF-1.4\n%\n");
    const loaded = await intake().loadAttachments([{ mime_type: "application/pdf", original_path: pdf, total_bytes: MAX_DOCUMENT_BYTES + 1 }], "chat", { recheck: true });
    expect(sorted(loaded)).toEqual({ images: 0, documents: [], files: [{ filename: "big.pdf", status: "saved", byteSize: 11 }], deferred: [], failed: [], oversized: [pdf] });
    const bare = await intake(false).loadAttachments([{ mime_type: "application/pdf", original_path: pdf, total_bytes: MAX_DOCUMENT_BYTES + 1 }], "chat", { recheck: true });
    expect(sorted(bare).files).toEqual([{ filename: "big.pdf", status: "too-large", byteSize: MAX_DOCUMENT_BYTES + 1 }]);
  });

  it("leaves a large document that cannot be cloned for the watch to copy off the queue", async () => {
    const pdf = put("huge.pdf", "");
    truncateSync(pdf, MAX_DOCUMENT_BYTES + 1);
    const loaded = await intake().loadAttachments([{ transfer_name: "huge.pdf", mime_type: "application/pdf", original_path: pdf }], "chat");
    expect(sorted(loaded)).toEqual({ images: 0, documents: [], files: [], deferred: ["huge.pdf"], failed: [], oversized: [] });
  });
});
