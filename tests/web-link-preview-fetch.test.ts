import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { isPublicAddress, networksOf } from "../src/web/link-preview/address.js";
import { LinkFetchError, safeFetch, type SafeFetchOptions } from "../src/web/link-preview/safe-fetch.js";

/**
 * The link preview's fetch is a door from a chat message into the owner's
 * network. These hold it shut: what may be asked for, which addresses may be
 * reached (on every hop), that the connection goes where the check looked,
 * and the time, size and redirect limits.
 */

describe("which addresses a preview may reach", () => {
  it.each([
    "127.0.0.1", "127.255.0.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.101.102.103",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.10",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::1", "2001:0:4136::1", "ff02::1",
    "not-an-ip", "",
  ])("refuses %s", (address) => { expect(isPublicAddress(address)).toBe(false); });
  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "93.184.216.34", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("the machine's own networks", () => {
  const own = networksOf({
    en0: [
      { address: "2601:646:8000:1::42", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: false, cidr: "2601:646:8000:1::42/64", scopeid: 0 },
      { address: "81.2.69.160", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "81.2.69.160/24" },
    ],
  });
  it("refuses a global address on a network this machine is on", () => {
    expect(isPublicAddress("2601:646:8000:1::1", own)).toBe(false);
    expect(isPublicAddress("81.2.69.1", own)).toBe(false);
  });
  it("allows the same kind of address elsewhere", () => {
    expect(isPublicAddress("2601:646:8000:2::1", own)).toBe(true);
    expect(isPublicAddress("81.2.70.1", own)).toBe(true);
  });
});

let server: Server;
let port: number;
let handler: (req: IncomingMessage, res: ServerResponse) => void;
let seen: IncomingMessage[];

beforeEach(async () => {
  seen = [];
  handler = (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html><head><title>ok</title></head></html>"); };
  server = createServer((req, res) => { seen.push(req); handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });

/**
 * The test server lives on loopback, which the real rule refuses; here only
 * that one address counts as "public", under the names the resolver gives it.
 * Everything else still goes through the real checks.
 */
const names: Record<string, string[]> = {
  "public.test": ["127.0.0.1"],
  "internal.test": ["10.0.0.5"],
  "metadata.test": ["169.254.169.254"],
  "mixed.test": ["127.0.0.1", "192.168.0.10"],
};
function options(over: Partial<SafeFetchOptions> = {}): SafeFetchOptions {
  return {
    accept: () => true, maxBytes: 64 * 1024, userAgent: "tomo-test", timeoutMs: 2_000,
    resolve: async (host) => (names[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    allowAddress: (address) => address === "127.0.0.1",
    allowPort: (p) => p === port,
    ...over,
  };
}
const at = (host: string, path = "/") => `http://${host}:${port}${path}`;
async function refusal(work: Promise<unknown>): Promise<string> {
  try { await work; } catch (error) { if (error instanceof LinkFetchError) return error.code; throw error; }
  throw new Error("fetched");
}

/**
 * The same fetch twice at once, with the deadline under test and with twice that, the longer started
 * first: "gave up at its deadline" is the near one ending first. Their timers fire in order however slow
 * the machine, where a budget in ms around one fetch is what a loaded runner overshoots.
 */
function nearAndFar(timeoutMs: number): { near: Promise<string>; first: Promise<"near" | "far"> } {
  const far = refusal(safeFetch(at("public.test"), options({ timeoutMs: 2 * timeoutMs })));
  const near = refusal(safeFetch(at("public.test"), options({ timeoutMs })));
  return { near, first: Promise.race([near.then(() => "near" as const), far.then(() => "far" as const, () => "far" as const)]) };
}

describe("safeFetch", () => {
  it("fetches a public page", async () => {
    const got = await safeFetch(at("public.test"), options());
    expect(got.body.toString()).toContain("<title>ok</title>");
    expect(seen[0].headers.host).toBe(`public.test:${port}`);
  });

  it("refuses schemes other than http(s), credentials in the URL and other ports", async () => {
    for (const url of ["file:///etc/passwd", "ftp://public.test/", "gopher://public.test/", "data:text/html,hi", "javascript:alert(1)", `http://user:pw@public.test:${port}/`]) {
      expect(await refusal(safeFetch(url, options())), url).toBe("url");
    }
    // The real rule: only the default ports.
    expect(await refusal(safeFetch("http://public.test:8080/", options({ allowPort: undefined })))).toBe("url");
    expect(seen).toHaveLength(0);
  });

  it("refuses loopback, private and metadata addresses, written as literals in any form", async () => {
    const real = options({ allowAddress: undefined, allowPort: undefined, resolve: undefined });
    for (const url of ["http://127.0.0.1/", "http://localhost./", "http://[::1]/", "http://169.254.169.254/latest/meta-data/", "http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/",
      "http://[::ffff:127.0.0.1]/", "http://[::127.0.0.1]/", "http://[64:ff9b::7f00:1]/", "http://[2002:7f00:1::]/", "http://[fd7a:115c:a1e0::1]/", "http://10.0.0.1/", "http://192.168.1.1/", "http://100.100.100.100/", "http://0.0.0.0/"]) {
      expect(await refusal(safeFetch(url, real)), url).toBe("address");
    }
  });

  it("refuses a name that resolves to a private address, or to any private address among public ones", async () => {
    expect(await refusal(safeFetch(at("internal.test"), options()))).toBe("address");
    expect(await refusal(safeFetch(at("metadata.test"), options()))).toBe("address");
    expect(await refusal(safeFetch(at("mixed.test"), options()))).toBe("address");
    expect(await refusal(safeFetch(at("unknown.test"), options()))).toBe("address");
    expect(seen).toHaveLength(0);
  });

  it("checks every redirect hop, not only the first", async () => {
    handler = (req, res) => {
      if (req.url === "/to-internal") { res.writeHead(302, { location: at("internal.test", "/admin") }); res.end(); return; }
      if (req.url === "/to-metadata") { res.writeHead(301, { location: "http://169.254.169.254/latest/meta-data/" }); res.end(); return; }
      if (req.url === "/to-file") { res.writeHead(307, { location: "file:///etc/passwd" }); res.end(); return; }
      res.writeHead(200); res.end("x");
    };
    expect(await refusal(safeFetch(at("public.test", "/to-internal"), options()))).toBe("address");
    expect(await refusal(safeFetch(at("public.test", "/to-metadata"), options()))).toBe("address");
    expect(await refusal(safeFetch(at("public.test", "/to-file"), options()))).toBe("url");
    expect(seen.map((r) => r.url)).toEqual(["/to-internal", "/to-metadata", "/to-file"]);
  });

  it("connects to the address it checked: a name that answers differently later (DNS rebinding) changes nothing", async () => {
    let asked = 0;
    const rebinding = options({ resolve: async () => (asked++ === 0 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.0.0.5", family: 4 }]) });
    const got = await safeFetch(at("rebind.test"), rebinding);
    expect(got.body.toString()).toContain("ok");
    // One lookup for the one hop: the socket did not resolve the name again.
    expect(asked).toBe(1);
    expect(seen[0].headers.host).toBe(`rebind.test:${port}`);
  });

  it("follows at most MAX_REDIRECTS redirects", async () => {
    handler = (req, res) => {
      const n = Number(req.url!.slice(1));
      if (n < 10) { res.writeHead(302, { location: `/${n + 1}` }); res.end(); return; }
      res.writeHead(200); res.end("end");
    };
    expect(await refusal(safeFetch(at("public.test", "/0"), options()))).toBe("redirects");
    expect(seen).toHaveLength(5);
    expect((await safeFetch(at("public.test", "/6"), options())).body.toString()).toBe("end");
  });

  it("refuses a body over the limit, declared or not, and a compressed one that grows over it", async () => {
    handler = (req, res) => {
      if (req.url === "/declared") { res.writeHead(200, { "content-length": String(1024 * 1024) }); res.end(Buffer.alloc(1024 * 1024)); return; }
      if (req.url === "/chunked") { res.writeHead(200); for (let i = 0; i < 40; i++) res.write(Buffer.alloc(4096)); res.end(); return; }
      res.writeHead(200, { "content-encoding": "gzip" }); res.end(gzipSync(Buffer.alloc(8 * 1024 * 1024)));
    };
    for (const path of ["/declared", "/chunked", "/bomb"]) expect(await refusal(safeFetch(at("public.test", path), options())), path).toBe("size");
  });

  it("gives up at its deadline, a server that never answers included", async () => {
    handler = () => { /* never answers */ };
    const { near, first } = nearAndFar(300);
    expect(await near).toBe("timeout");
    expect(await first).toBe("near");
  });

  it("gives up at its deadline while a body trickles in", async () => {
    handler = (_req, res) => { res.writeHead(200); const timer = setInterval(() => res.write("."), 50); res.on("close", () => clearInterval(timer)); };
    expect(await refusal(safeFetch(at("public.test"), options({ timeoutMs: 400 })))).toBe("timeout");
  });

  it("gives up at its deadline when a compressed body stalls", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.write(gzipSync(Buffer.alloc(4096)).subarray(0, 100)); /* and then nothing */
    };
    const { near, first } = nearAndFar(400);
    expect(await near).toBe("timeout");
    expect(await first).toBe("near");
  });

  it("stops reading once the head is in, however long the page", async () => {
    handler = (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.write("<html><head><title>t</title></head><body>"); /* and never ends */ };
    const got = await safeFetch(at("public.test"), options({ enough: (b) => b.includes("</head>") }));
    expect(got.partial).toBe(true);
    expect(got.body.toString()).toContain("</head>");
  });

  it("refuses a type it was not asked for", async () => {
    handler = (_req, res) => { res.writeHead(200, { "content-type": "image/svg+xml" }); res.end("<svg/>"); };
    expect(await refusal(safeFetch(at("public.test"), options({ accept: (t) => t === "image/png" })))).toBe("type");
  });

  it("sends no cookie or credentials of the owner's", async () => {
    await safeFetch(at("public.test"), options());
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers.authorization).toBeUndefined();
  });
});
