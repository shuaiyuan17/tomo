import { describe, it, expect, vi } from "vitest";

// Stub the logger so intentionally-failing cases don't flush a real ERROR
// line to stderr. Same pattern as imageStore.test.ts.
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const {
  buildDocumentPath,
  documentMimeToExt,
  formatDocumentMarker,
  isSupportedDocumentMime,
  readBodyWithCap,
  MAX_DOCUMENT_BYTES,
} = await import("../src/channels/documentStore.js");

describe("documentMimeToExt", () => {
  it("maps PDF and common text formats", () => {
    expect(documentMimeToExt("application/pdf")).toBe("pdf");
    expect(documentMimeToExt("text/plain")).toBe("txt");
    expect(documentMimeToExt("text/markdown")).toBe("md");
    expect(documentMimeToExt("text/csv")).toBe("csv");
    expect(documentMimeToExt("application/json")).toBe("json");
  });

  it("falls back to subtype for unknown application/* and text/*", () => {
    expect(documentMimeToExt("application/xml")).toBe("xml");
    expect(documentMimeToExt("text/yaml")).toBe("yaml");
  });

  it("returns bin for unsupported families or missing", () => {
    expect(documentMimeToExt(undefined)).toBe("bin");
    expect(documentMimeToExt("image/png")).toBe("bin");
    expect(documentMimeToExt("video/mp4")).toBe("bin");
  });
});

describe("isSupportedDocumentMime", () => {
  it("accepts application/pdf (case-insensitive)", () => {
    expect(isSupportedDocumentMime("application/pdf")).toBe(true);
    expect(isSupportedDocumentMime("APPLICATION/PDF")).toBe(true);
  });

  it("rejects images and other types", () => {
    expect(isSupportedDocumentMime("image/png")).toBe(false);
    expect(isSupportedDocumentMime("text/plain")).toBe(false);
    expect(isSupportedDocumentMime(undefined)).toBe(false);
  });
});

describe("formatDocumentMarker", () => {
  it("notes documents that are still downloading", () => {
    expect(formatDocumentMarker(1, [], 1)).toBe("[Sent a document, still downloading — will follow in a separate message once received]");
    expect(formatDocumentMarker(2, ["/abs/a.pdf"], 1)).toBe(
      "[Sent 2 documents, saved to: /abs/a.pdf; 1 still downloading — will follow in a separate message once received]",
    );
  });

  it("returns empty string for zero docs", () => {
    expect(formatDocumentMarker(0, [])).toBe("");
  });

  it("singular vs plural, without paths when none were saved", () => {
    expect(formatDocumentMarker(1, [])).toBe("[Sent a document]");
    expect(formatDocumentMarker(3, [])).toBe("[Sent 3 documents]");
  });

  it("appends saved paths when present", () => {
    expect(formatDocumentMarker(1, ["/tmp/foo.pdf"])).toBe(
      "[Sent a document, saved to: /tmp/foo.pdf]",
    );
    expect(formatDocumentMarker(2, ["/tmp/a.pdf", "/tmp/b.pdf"])).toBe(
      "[Sent 2 documents, saved to: /tmp/a.pdf, /tmp/b.pdf]",
    );
  });
});

describe("buildDocumentPath", () => {
  it("composes a date-folder path with timestamp + session + guid + ext", () => {
    const ts = new Date(2026, 4, 5, 22, 33, 7); // local time
    const result = buildDocumentPath("/base", "application/pdf", {
      sessionKey: "imessage_dm",
      guid: "abcdef1234567890",
      timestamp: ts,
    });
    expect(result.dir).toBe("/base/memory/incoming-documents/2026-05-05");
    expect(result.filename).toMatch(/^223307_imessage_dm_abcdef12\.pdf$/);
  });

  it("includes the sanitized filename stem when provided", () => {
    const ts = new Date(2026, 4, 5, 9, 1, 2);
    const result = buildDocumentPath("/base", "application/pdf", {
      sessionKey: "tg",
      guid: "g123",
      filename: "Lab Results — May 2026.pdf",
      timestamp: ts,
    });
    // Hyphen char (—) should be replaced with underscore
    expect(result.filename).toBe("090102_tg_g123_Lab_Results___May_2026.pdf");
  });

  it("sanitizes session and guid characters", () => {
    const ts = new Date(2026, 4, 5, 0, 0, 0);
    const result = buildDocumentPath("/base", "application/pdf", {
      sessionKey: "weird/session!",
      guid: "x".repeat(40),
      timestamp: ts,
    });
    expect(result.filename).toMatch(/^000000_weird_session__/);
    // Truncated to 8 chars
    expect(result.filename).toContain("xxxxxxxx.pdf");
  });

  it("handles missing meta fields with fallbacks", () => {
    const ts = new Date(2026, 4, 5, 0, 0, 0);
    const result = buildDocumentPath("/base", "application/pdf", { timestamp: ts });
    expect(result.filename).toBe("000000_session_unknown.pdf");
  });
});

// saveInboundDocument is tested with the other two stores' save functions in
// tests/fileStore.test.ts (one describe.each over the shared write path).

describe("MAX_DOCUMENT_BYTES", () => {
  it("matches Anthropic's 32 MB PDF cap", () => {
    expect(MAX_DOCUMENT_BYTES).toBe(32 * 1024 * 1024);
  });
});

describe("readBodyWithCap", () => {
  // Build a Response whose body is a ReadableStream emitting `chunks` in order.
  function streamResponse(chunks: Uint8Array[]): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    return new Response(stream);
  }

  it("returns the buffer when total size is within cap", async () => {
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
    const buf = await readBodyWithCap(streamResponse(chunks), 100);
    expect(buf).not.toBeNull();
    expect(buf!.length).toBe(5);
    expect(Array.from(buf!)).toEqual([1, 2, 3, 4, 5]);
  });

  it("returns null and stops reading when cap is exceeded mid-stream", async () => {
    // An endless body, produced on demand: only a reader that stops and
    // cancels the source ever returns.
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    const buf = await readBodyWithCap(new Response(stream), 10);
    expect(buf).toBeNull();
    expect(cancelled).toBe(true);
    // 4 + 4 + 4 crosses 10 on the third chunk; nothing is read after that.
    expect(pulls).toBe(3);
  });

  it("falls back to arrayBuffer + post-check when body is missing", async () => {
    // A Response with no body (e.g. some 204-style edge cases). We construct
    // one by passing null body, then patch arrayBuffer to return a small
    // payload — verifying we still get a Buffer back.
    const res = new Response(null);
    Object.defineProperty(res, "body", { value: null });
    res.arrayBuffer = async () => new Uint8Array([7, 8, 9]).buffer;
    const buf = await readBodyWithCap(res, 100);
    expect(buf).not.toBeNull();
    expect(Array.from(buf!)).toEqual([7, 8, 9]);
  });

  it("falls back path also enforces cap via post-check", async () => {
    const res = new Response(null);
    Object.defineProperty(res, "body", { value: null });
    res.arrayBuffer = async () => new Uint8Array(20).buffer;
    const buf = await readBodyWithCap(res, 5);
    expect(buf).toBeNull();
  });
});
