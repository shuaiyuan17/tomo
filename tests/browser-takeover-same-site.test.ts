import { describe, expect, it } from "vitest";
import { sameSite } from "../src/browser-takeover/same-site.js";

describe("sameSite", () => {
  it.each([
    ["https://idmsa.example.com", "https://authorize.music.example.com"],
    ["https://example.com", "https://www.example.com"],
    ["https://x.shop.co.uk", "https://shop.co.uk"],
    ["https://a.alice.github.io", "https://alice.github.io"],
    ["http://www.example.com", "https://www.example.com"],
    ["http://a.example.com", "http://b.example.com"],
    ["https://www.example.com", "https://www.example.com:8443"],
    // No registrable domain: the very same origin only.
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["https://github.io", "https://github.io"],
  ])("%s to %s goes on", (from, to) => { expect(sameSite(from, to)).toBe(true); });

  it.each([
    ["https://www.example.com", "https://www.example.org"],
    ["https://example.com", "https://example.com.evil.net"],
    ["https://example.com", "https://notexample.com"],
    ["https://a.co.uk", "https://b.co.uk"],
    ["https://a.github.io", "https://b.github.io"],
    ["https://github.io", "https://a.github.io"],
    ["https://a.pages.dev", "https://b.pages.dev"],
    ["https://console.amazonaws.com", "https://bucket.s3.amazonaws.com"],
    ["https://www.example.com", "http://www.example.com"],
    ["https://www.example.com", "http://login.example.com"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:4000"],
    ["http://10.0.0.1", "http://11.0.0.1"],
    ["http://[::1]:3000", "http://[::1]:4000"],
    ["http://localhost:3000", "http://localhost:4000"],
    ["http://a.localhost", "http://b.localhost"],
    ["http://nas.local", "http://www.nas.local"],
    ["https://www.example.com", "about:blank"],
    ["https://www.example.com", "ftp://www.example.com"],
    ["https://www.example.com", ""],
    ["", ""],
  ])("%s to %s is another site", (from, to) => { expect(sameSite(from, to)).toBe(false); });
});
