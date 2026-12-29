import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  isSecretFieldName,
  redactLogRecord,
  redactSecretValue,
  redactSerializedError,
  redactSecrets,
  scrubSecretValues,
} from "../src/redact.js";
import { growthOverFourfold, LONG_RUN_TAILS, LONG_RUN_UNITS, randomStrings } from "./helpers/long-input.js";
import { showsNoMore } from "./helpers/masked.js";

// A token shaped like a real Telegram one. Long enough that `***` + last four
// is meaningfully different from the whole thing.
const TOKEN = "8123456:AAH-not-a-real-bot-token-abcdef9xQz";

describe("redactSecrets", () => {
  it("redacts credential-shaped field names and leaves the rest verbatim", () => {
    expect(redactSecrets({ token: TOKEN, allowlist: "123456789" })).toEqual({
      token: "***9xQz",
      allowlist: "123456789",
    });
    expect(redactSecrets({ auth: { baseUrl: "http://x", apiKey: "sk-abcdef" } })).toEqual({
      // Too short to keep a tail: four of nine characters is not a fingerprint.
      auth: { baseUrl: "http://x", apiKey: "***" },
    });
  });

  // Substring matching would redact `tokens` out of every "Run completed"
  // line, the daemon's most useful record. A count is not a credential.
  it("does not mistake a token COUNT for a token", () => {
    for (const name of ["tokens", "inputTokens", "outputTokens", "maxTokens", "tokenCount", "cacheReadTokens"]) {
      expect(isSecretFieldName(name), name).toBe(false);
    }
  });

  it("leaves the real Run completed record intact", () => {
    // The exact shape from live-session.ts. `tokens` is a STRING here, which
    // is why a value-type check would not save it either.
    const record = {
      session: "dm:alice",
      turns: 3,
      duration: "1200ms",
      cost: "$0.0123",
      totalCost: "$1.2345",
      tokens: "in:1234 out:567",
      cache: "read:800 created:120",
      context: "45% of 200000",
    };
    expect(redactLogRecord(record)).toBe(record);
  });

  it("keeps routing identifiers readable", () => {
    // The whole point of a log line is usually the session it happened in.
    for (const name of ["key", "sessionKey", "storeKey", "channelKey", "chatKey", "keyword"]) {
      expect(isSecretFieldName(name)).toBe(false);
    }
    for (const name of ["token", "apiKey", "api_key", "GroupSecret", "password", "Authorization", "cookie", "privateKey"]) {
      expect(isSecretFieldName(name)).toBe(true);
    }
  });

  it("gives up the tail only when there is enough value to spare it", () => {
    // A real credential is long, and its last four characters identify which
    // one it is. A short value's last four are a substantial share of it.
    expect(redactSecretValue("abcdefghijkl")).toBe("***ijkl");
    expect(redactSecretValue(TOKEN)).toBe("***9xQz");
    expect(redactSecretValue("abcdefghijk")).toBe("***");
    expect(redactSecretValue("abcde")).toBe("***");
    expect(redactSecretValue("abcd")).toBe("***");
    expect(redactSecretValue({ nested: 1 })).toBe("***");
  });

  it("matches secret names whatever the casing or separator", () => {
    for (const name of ["Token", "TOKEN", "API_KEY", "X-Api-Key", "apiKey", "Client_Secret"]) {
      expect(isSecretFieldName(name)).toBe(true);
    }
  });

  // A `seen` set that is never unwound reports the second sighting of a
  // shared-but-acyclic node as a cycle. Config and log objects are full of
  // shared references, so that would turn real values into "[Circular]".
  it("distinguishes a shared reference from a cycle", () => {
    const shared = { name: "alice" };
    expect(redactSecrets({ a: shared, b: shared })).toEqual({
      a: { name: "alice" },
      b: { name: "alice" },
    });

    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    expect(redactSecrets(cyclic)).toEqual({ name: "loop", self: "[Circular]" });
  });

  // Walking only Object.prototype objects would hand back a class instance
  // nested at depth 2 whole — and JSON.stringify would then emit its own
  // enumerable `token`.
  it("walks class instances, not just plain objects", () => {
    class Client {
      url = "https://api.example.com";
      token = "sk-ant-NESTEDSECRET123456";
    }
    expect(redactLogRecord({ a: { cfg: new Client() } }))
      .toEqual({ a: { cfg: { url: "https://api.example.com", token: "[Redacted]" } } });
  });

  it("passes structured non-plain values through instead of flattening them", () => {
    const when = new Date("2020-01-01T00:00:00.000Z");
    const out = redactSecrets({ when, tags: new Set(["a"]), re: /x/ }) as Record<string, unknown>;
    // Rebuilding these from Object.entries would leave {} and destroy the
    // value they were logged for.
    expect(out.when).toBe(when);
    expect(out.tags).toBeInstanceOf(Set);
    expect(out.re).toBeInstanceOf(RegExp);
  });
});

// The field-name rule protects structured data. It cannot reach the pino
// MESSAGE, and that is where the daemon's largest exposure is:
// `summarizeToolResult` puts the first 500 characters of every tool result
// into the message at info, so without a scrub `Read ~/.tomo/config.json`
// would write live credentials into ~/.tomo/logs/tomo.log.
describe("redactLogRecord", () => {
  it("censors secret-named fields at any depth and returns the record when there is nothing to censor", () => {
    const clean = { sessionKey: "dm:alice", nested: { count: 2 } };
    // Untouched AND not cloned: this runs on every log line at debug level.
    expect(redactLogRecord(clean)).toBe(clean);

    expect(redactLogRecord({ config: { channels: { telegram: { token: TOKEN } } } }))
      .toEqual({ config: { channels: { telegram: { token: "[Redacted]" } } } });
    expect(redactLogRecord({ list: [{ apiKey: "sk-live-abcdefghijkl" }] }))
      .toEqual({ list: [{ apiKey: "[Redacted]" }] });
  });
});

// The deep pass runs in pino's `formatters.log` hook, which is OUTSIDE its
// guarded serialization: anything thrown here escapes the log call into the
// code that was logging, and an uncaught throw exits the daemon
// (process-handlers.ts).
describe("redactLogRecord survives hostile records", () => {
  it("does not let a throwing getter take the log call with it", () => {
    const record = {
      a: {
        get boom(): string { throw new Error("getter blew up"); },
        token: "sk-ant-abcdefghij123456",
      },
    };
    // The bad property costs itself and nothing else — the sibling secret is
    // still redacted.
    expect(redactLogRecord(record)).toEqual({
      a: { boom: "[Unreadable]", token: "[Redacted]" },
    });
  });

  it("does not throw on an object that cannot be enumerated", () => {
    const { proxy, revoke } = Proxy.revocable({ x: 1 }, {});
    revoke();
    // Even classifying it throws (getPrototypeOf on a revoked proxy), so this
    // must not reach the last-resort catch either.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => redactLogRecord({ p: proxy })).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("a record the walker fails on goes out as a placeholder, not as it is", () => {
    // An array whose `map` throws: classified fine, then the walk itself throws.
    const hostile = new Proxy(["sk-ant-abcdefghij123456"], {
      get: (target, key, receiver) => { if (key === "map") throw new Error("no map"); return Reflect.get(target, key, receiver) as unknown; },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = JSON.stringify([redactLogRecord({ list: hostile }), redactSerializedError({ message: "x", list: hostile })]);
      expect(out).not.toContain("sk-ant-");
      expect(out).toContain("[Redaction failed]");
    } finally {
      warn.mockRestore();
    }
  });

  it("caps depth instead of overflowing the stack", () => {
    const root: Record<string, unknown> = {};
    let cursor = root;
    for (let i = 0; i < 60_000; i++) {
      const next: Record<string, unknown> = {};
      cursor.n = next;
      cursor = next;
    }
    cursor.token = "sk-ant-abcdefghij123456";

    let out: unknown;
    expect(() => { out = redactLogRecord(root); }).not.toThrow();
    // Everything below the cap is replaced by a marker, so nothing deep goes
    // out unredacted either.
    let node = out as Record<string, unknown>;
    for (let i = 0; i < 31; i++) node = node.n as Record<string, unknown>;
    expect(node.n).toBe("[Depth limit]");
  });
});

// A credential under a field name no rule could match. imessage-imsg.ts logs
// child-process RPC params, which is exactly this shape.
describe("redactLogRecord scrubs string values", () => {
  it("takes the password out of a connection string, keeping scheme and user", () => {
    expect(redactLogRecord({ dbUrl: "postgres://admin:S3cretPass99@host/db" }))
      .toEqual({ dbUrl: "postgres://admin:***@host/db" });
  });

  it("takes the credential out of a header carried as a value", () => {
    expect(redactLogRecord({ header: "Authorization: Bearer sk-ant-abcdefghij1234567890" }))
      .toEqual({ header: "Authorization: Bearer ***" });
  });

  it("leaves a URL with no userinfo alone", () => {
    const record = { url: "https://api.example.com:443/v1", note: "see https://example.com/a:b" };
    expect(redactLogRecord(record)).toBe(record);
  });
});

describe("redactSerializedError", () => {
  it("keeps Date and Buffer intact while still scrubbing strings", () => {
    // A walker without the opaque guard flattens both to {}.
    const when = new Date("2020-01-01T00:00:00.000Z");
    const buf = Buffer.from("hi");
    const out = redactSerializedError({
      when,
      buf,
      message: `failed for ${TOKEN}`,
    }) as Record<string, unknown>;
    expect(out.when).toBe(when);
    expect(Buffer.isBuffer(out.buf)).toBe(true);
    expect(out.message).not.toContain(TOKEN);
  });

  it("reaches into a serialized error tree that a plain-object walker rejects", () => {
    // pino.stdSerializers.err output has a non-Object prototype, and
    // formatters.log runs before serializers, so this is the only pass that
    // can see inside an error.
    const serialized = Object.create({ notOwn: 1 });
    Object.assign(serialized, {
      type: "Error",
      message: `failed for ${TOKEN}`,
      stack: "Error: failed\n    at x",
      response: { data: { config: { headers: { Authorization: `Bearer ${TOKEN}` } } } },
    });

    const out = redactSerializedError(serialized) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toContain(TOKEN);
    // Depth 6, past any practical path ladder.
    expect((out.response as Record<string, Record<string, Record<string, Record<string, string>>>>)
      .data.config.headers.Authorization).toBe("[Redacted]");
    // The stack survives — the serializer is wrapped, not replaced.
    expect(out.stack).toBe("Error: failed\n    at x");
    expect(out.type).toBe("Error");
  });

  it("recurses into AggregateError sub-errors", () => {
    const serialized = {
      type: "AggregateError",
      message: "all failed",
      aggregateErrors: [
        { type: "Error", message: `sub failed with ${TOKEN}`, stack: `at f ${TOKEN}` },
      ],
    };
    const text = JSON.stringify(redactSerializedError(serialized));
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("sub failed with ***");
  });
});

describe("scrubSecretValues", () => {
  it("redacts issuer-shaped credentials out of free text", () => {
    const cases: Array<[string, string]> = [
      ["8123456:AAH-not-a-real-bot-token-9xQzAbCdEf", "telegram bot token"],
      ["sk-ant-api03-abcdefghijklmnopqrstuv", "anthropic key"],
      ["sk-abcdefghijklmnopqrstuv", "openai key"],
      ["ghp_abcdefghijklmnopqrstuvwxyz0123", "github token"],
      ["github_pat_11ABCDEFG0abcdefghijklmno", "github fine-grained pat"],
      ["xoxb-123456789012-abcdefghijkl", "slack token"],
      ["AKIAIOSFODNN7EXAMPLE", "aws access key id"],
    ];
    for (const [secret, label] of cases) {
      const scrubbed = scrubSecretValues(`tool output containing ${secret} here`);
      expect(scrubbed, label).not.toContain(secret);
      expect(scrubbed, label).toContain("***");
    }
  });

  it("keeps the key and drops the value for key/value and header forms", () => {
    expect(scrubSecretValues('{"access_token":"abcdef123456","user":"alice"}'))
      .toBe('{"access_token":"***","user":"alice"}');
    expect(scrubSecretValues("Authorization: Bearer abcdef123456"))
      .toContain("Authorization");
    expect(scrubSecretValues("Authorization: Bearer abcdef123456"))
      .not.toContain("abcdef123456");
    expect(scrubSecretValues("client_secret=hunter2hunter2")).toBe("client_secret=***");
    // Non-secrets are left alone; the line still has to read.
    expect(scrubSecretValues("Read /Users/x/notes.md (240 lines)"))
      .toBe("Read /Users/x/notes.md (240 lines)");
  });

  // Real lines from tomo.log that a looser Bearer/Basic/Token rule destroys.
  // A log scrubber that mangles prose gets turned off, so these matter as
  // much as the leaks.
  it("leaves ordinary prose alone", () => {
    const untouched = [
      "assuming basic features are supported",
      "Missing token endpoint or client id",
      "OAuth token response did not include access_token",
      "access token expired.",
      "Bearer token refresh failed",
      "Read /Users/x/notes.md (240 lines)",
      "Basic auth is not configured",
      "token: null",
      // Header names in front of prose, not credentials.
      "Authorization: required for this endpoint",
      "Cookie: required",
      // A looser key/value rule eats the first word of the sentence.
      "secret: the meeting is at 3",
      "authentication token: expired",
      "password: unset",
    ];
    for (const line of untouched) {
      expect(scrubSecretValues(line), line).toBe(line);
    }
  });

  // An unquoted Authorization rule that consumes to end of line destroys the
  // rest of a curl command in tomo.log and the watch feed.
  it("takes the credential out of a header without eating the rest of the line", () => {
    expect(scrubSecretValues("curl -H 'Authorization: Bearer abc123def456ghi789' https://example.com/api"))
      .toBe("curl -H 'Authorization: Bearer ***' https://example.com/api");
    expect(scrubSecretValues("Cookie: session=abc123def456ghi789; Path=/"))
      .toContain("Path=/");
    expect(scrubSecretValues("Cookie: session=abc123def456ghi789; Path=/"))
      .not.toContain("abc123def456");
    expect(scrubSecretValues('{"Set-Cookie":"sid=abcdef123456"}'))
      .toBe('{"Set-Cookie":"***"}');
  });

  it("still catches a real Bearer credential", () => {
    // The scheme is kept and only the credential goes. Consuming the whole
    // value looks tidier but the unquoted rule then has to run to end of line,
    // which destroys the rest of a curl command.
    expect(scrubSecretValues("Authorization: Bearer abc123def456ghi789jkl"))
      .toBe("Authorization: Bearer ***");
    // ...and does not eat the sentence's full stop.
    expect(scrubSecretValues("sent Bearer abc123def456ghi789jkl."))
      .toBe("sent Bearer ***.");
  });

  // A bot-token rule of `\d{6,}:` backtracks quadratically, and tool output is attacker-influenced.
  // Timed at a size where linear and quadratic are far apart: 256k digits take 19 ms, and up to 174 ms
  // with every core busy and ten processes thrashing memory; quadratic rules take 4 s to a minute. A
  // ratio of two sizes does not hold here: under memory load the large input falls out of cache and the
  // small ones do not.
  it("does not backtrack quadratically on a long digit run", () => {
    const digits = "9".repeat(256_000);
    const started = performance.now();
    expect(scrubSecretValues(digits)).toBe(digits);
    // wait-ok: 1 s is six times the slowest linear run seen loaded and a quarter of the fastest quadratic.
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("takes out a whole quoted value, with the other quote or escaped ones in it", () => {
    for (const key of ["password", "Cookie"]) {
      expect(scrubSecretValues(`{"${key}": "don't-tell", "n": 1}`)).toBe(`{"${key}": "***", "n": 1}`);
      expect(scrubSecretValues(`{"${key}": "ab\\"cd", "n": 1}`)).toBe(`{"${key}": "***", "n": 1}`);
      expect(scrubSecretValues(`${key}='say "hi"' n=1`)).toBe(`${key}='***' n=1`);
      expect(scrubSecretValues(`${key}="C:\\dir\\" n=1`)).toBe(`${key}="***" n=1`);
      expect(scrubSecretValues(`${key}="C:\\dir\\" n=1 ${key}="another"`)).toBe(`${key}="***" n=1 ${key}="***"`);
      expect(scrubSecretValues(`${key}="C:\\dir\\" n=1 ${key}=       ".another"`)).toBe(`${key}="***" n=1 ${key}=       "***"`);
    }
    expect(scrubSecretValues('{"token": "null", "n": 1}')).toBe('{"token": "null", "n": 1}');
  });

  // At eight times the sizes on which quadratic matching took 167 ms: 6 to 14 ms linear, up to 164 ms
  // loaded as above, and about 10 s quadratic.
  it("stays linear on quoted values that never close", () => {
    for (const text of ["password='\\".repeat(64_000), 'password="\\" '.repeat(64_000), "password=\"" + "\\a'".repeat(160_000)]) {
      const started = performance.now();
      scrubSecretValues(text);
      // wait-ok: 1 s is six times the slowest linear run seen loaded and a tenth of quadratic.
      expect(performance.now() - started, text.slice(0, 12)).toBeLessThan(1_000);
    }
  });

  // grammY reports failures by echoing the request URL, where the token is
  // glued to `bot` with no word boundary in front of the digits.
  it("catches a bot token embedded in an API URL", () => {
    const scrubbed = scrubSecretValues(
      `Call to 'getUpdates' failed: https://api.telegram.org/bot${TOKEN}/getUpdates`,
    );
    expect(scrubbed).not.toContain(TOKEN);
    expect(scrubbed).toContain("api.telegram.org/bot***/getUpdates");
  });
});

describe("configIssues secret redaction", () => {
  let home = "";

  async function loadWithConfigFile(content: string): Promise<typeof import("../src/config.js")> {
    home = join(tmpdir(), `tomo-redact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(join(home, ".tomo"), { recursive: true });
    writeFileSync(join(home, ".tomo", "config.json"), content);
    vi.resetModules();
    vi.stubEnv("HOME", home);
    return import("../src/config.js");
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    if (home) rmSync(home, { recursive: true, force: true });
    home = "";
  });

  // `parseChannels` validates a channel entry as one object, so a single
  // mistyped field could stringify its siblings with it — and configIssues
  // is printed by `tomo status`, the `tomo config` banner, and
  // `assertConfigValid()`'s throw (which launchd appends to
  // ~/.tomo/logs/launchd.err.log).
  it("never prints a bot token when a sibling field is invalid", async () => {
    const { configIssues, assertConfigValid } = await loadWithConfigFile(JSON.stringify({
      channels: { telegram: { token: TOKEN, allowlist: "123456789" } },
    }));

    const report = configIssues.join("\n");
    // Still an actionable message: which entry, which field, and enough of the
    // token to tell which one is on disk.
    expect(report).toContain("channels.telegram");
    expect(report).toContain("allowlist");
    expect(report).toContain("***9xQz");
    expect(report).not.toContain(TOKEN);
    expect(report).not.toContain("AAH-not-a-real-bot-token");

    // The same string is what the daemon dies with under launchd.
    expect(() => assertConfigValid()).toThrow(/channels\.telegram/);
    try {
      assertConfigValid();
    } catch (err) {
      expect((err as Error).message).not.toContain(TOKEN);
    }

    const { renderStatusReport } = await import("../src/cli/status.js");
    const rendered = renderStatusReport({
      version: "0.0.0",
      daemon: { pid: null, uptimeMs: null, autostart: false },
      configIssues,
      channels: [],
      sessions: [],
      cron: { total: 0, enabled: 0, failing: 0, upcoming: [] },
    });
    expect(rendered).toContain("daemon will refuse to start");
    expect(rendered).not.toContain(TOKEN);
  });

  it("redacts a value that is itself the secret", async () => {
    const { configIssues } = await loadWithConfigFile(JSON.stringify({
      groupSecret: 42,
      channels: { telegram: { allowlist: ["1"], token: { oops: TOKEN } } },
    }));

    const report = configIssues.join("\n");
    expect(report).toContain("groupSecret");
    expect(report).toContain("channels.telegram");
    expect(report).not.toContain("42");
    expect(report).not.toContain(TOKEN);
  });
});

/** Under vitest `TOMO_LOG_INLINE` is set (vitest.config.ts), so logger.ts
 *  writes the file with a synchronous `pino.destination`: no worker thread,
 *  and the line is on disk when the call returns. */
const readLog = (file: string) => readFileSync(file, "utf-8");

describe("logger redaction", () => {
  // Through the real logger.ts, not a copy of its setup: the path ladder,
  // the deep pass and the error serializer as the daemon wires them.
  // A ladder of literal redact.paths can always be out-nested. These are the
  // shapes that actually occur and that the ladder alone does not reach.
  it("censors credentials deeper than the path ladder, including inside errors", async () => {
    const dir = join(tmpdir(), `tomo-logger-deep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const file = join(dir, "tomo.log");
    vi.resetModules();
    vi.stubEnv("TOMO_LOG_FILE", file);
    try {
      const { log } = await import("../src/logger.js");

      // 1. Four levels deep — past `*.*.field`.
      log.error({ config: { channels: { telegram: { token: TOKEN } } } }, "deep config");
      // 2. An MCP server entry's Authorization header.
      log.error({ mcpServers: { acme: { headers: { Authorization: `Bearer ${TOKEN}` } } } }, "deep headers");
      // 3. An axios-shaped error carrying the header on the error object.
      const axiosErr = Object.assign(new Error("Request failed"), {
        config: { headers: { Authorization: `Bearer ${TOKEN}` } },
      });
      log.error({ err: axiosErr }, "axios shaped");
      // 4. grammY reports a failure by echoing the request URL.
      log.error(
        { err: new Error(`Call to 'getUpdates' failed: https://api.telegram.org/bot${TOKEN}/getUpdates`) },
        "grammy shaped",
      );
      // 5. The message itself — a tool result summary, which no object-level
      //    redaction can reach.
      log.info({ tool: "Read" }, `{"token":"${TOKEN}","allowlist":["123"]}`);

      const webToken = "tomo_web_" + "a".repeat(64);
      log.info(`Web UI: http://127.0.0.1:9465/?t=${webToken}`);
      log.info({ tool: "Read" }, webToken);
      // 6. The short path ladder's own cases: top level, nested, twice nested.
      log.info({ token: TOKEN }, "top level");
      log.error({ channel: { name: "telegram", token: TOKEN } }, "redaction probe");
      log.info({ config: { auth: { apiKey: "sk-secret" } } }, "twice nested");
      // 7. Not everything named "key" is a credential.
      log.info({ key: "dm:alice", sessionKey: "dm:alice" }, "identifiers");

      const contents = readLog(file);
      // Each ladder line censors exactly its one field, and nothing else.
      const ladder = contents.split("\n").filter((line) => /"msg":"(top level|redaction probe|twice nested)"/.test(line));
      expect(ladder).toHaveLength(3);
      expect(ladder.join("\n").match(/\[Redacted\]/g)).toHaveLength(3);
      expect(contents).not.toContain("sk-secret");
      expect(contents).toContain('"key":"dm:alice"');
      expect(contents).toContain('"sessionKey":"dm:alice"');
      expect(contents).not.toContain(webToken);
      expect(contents).toContain("deep config");
      expect(contents).toContain("axios shaped");
      expect(contents).toContain("grammy shaped");
      expect(contents).not.toContain(TOKEN);
      // The stack still survives redaction — the err serializer is wrapped,
      // not replaced.
      expect(contents).toContain("\"stack\"");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scrubSecretValues on long unbroken text", () => {
  it("a URL's password is cut wherever the pattern that tried every word as a scheme cut it, and where it missed one", () => {
    // Pieces no other rule reads, so the one rule is compared alone.
    const pieces = ["a", "b", "1", ".", "-", "+", "_", ":", "/", "://", "@", " ", "\n", "x:y@", "A", "ab://u:pw@h", ",", "://:", "8080/", "2024#", "7?"];
    let differ = 0;
    for (const seed of [1, 2, 3]) for (const text of randomStrings(pieces, 30_000, 16, seed)) {
      const [now, before] = [scrubSecretValues(text), text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s:/@]+@/gi, "$1:***@")];
      if (now === before) continue;
      differ++;
      // Only where the user name is empty or the password holds a slash.
      expect(text, JSON.stringify(text)).toMatch(/:\/\/:|:\/\/[^\s:/@]*:[^\s:@]*\/[^\s:@]*@/);
      if (!showsNoMore(now, before, "\\*\\*\\*")) expect.fail(`${JSON.stringify(text)}\n  hid:   ${JSON.stringify(before)}\n  shows: ${JSON.stringify(now)}`);
    }
    expect(differ).toBeGreaterThan(300);
  });

  const long = "x".repeat(5000);
  it.each([
    ["at the start", "postgres://admin:PASSW0RDx@host/db and more"],
    ["at the end", "connect postgres://admin:PASSW0RDx@host"],
    ["on a later line", "one\nurl=postgres://admin:PASSW0RDx@host\nthree"],
    ["after a dotted run that is not its scheme", `1.2.${"a.".repeat(2500)}git+ssh://admin:PASSW0RDx@host`],
    ["with a scheme that follows a digit and a dot", "1.http://admin:PASSW0RDx@host"],
    ["after a long run of other text", `${long} https://admin:PASSW0RDx@host`],
    ["twice in a row", "a://u:PASSW0RDx@h b://u:PASSW0RDx@h"],
    ["twice with nothing between", "a://u:PASSW0RDx@b://u:PASSW0RDx@h"],
    ["in upper case", "HTTPS://Admin:PASSW0RDx@HOST"],
    ["with no user name", "redis://:PASSW0RDx@cache:6379/0"],
    ["with a slash in it", "postgres://admin:abc/PASSW0RDx@host/db"],
    ["with a slash in it and no user name", "amqp://:PASSW0RDx/vhost@host"],
    ["that begins with digits before a # or a ?", "postgres://admin:2024#PASSW0RDx@db/x amqp://u:7?PASSW0RDx@h"],
  ])("a URL's password is cut %s", (_where, text) => {
    expect(scrubSecretValues(text)).not.toContain("PASSW0RDx");
  });

  it("a JWT is cut wherever the pattern that tried every eyJ in a run cut it, and where a word stood tight before it", () => {
    const pieces = ["eyJ", "aaaaaaaa", "abc", "-", "_", ".", "9", " ", "\n", "eyJaaaaaaaa.bbbbbbbb.cccccccc", "eyJaaaaaaaa-", ".bbbbbbbb", "/", "="];
    let differ = 0;
    for (const seed of [1, 2, 3]) for (const text of randomStrings(pieces, 30_000, 16, seed)) {
      const [now, before] = [scrubSecretValues(text), text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***")];
      if (now === before) continue;
      differ++;
      if (!showsNoMore(now, before, "\\*\\*\\*")) expect.fail(`${JSON.stringify(text)}\n  hid:   ${JSON.stringify(before)}\n  shows: ${JSON.stringify(now)}`);
    }
    expect(differ).toBeGreaterThan(300);
  });

  const JWT = "eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK";
  it.each([
    ["at the start", `${JWT} and more`],
    ["at the end", `token ${JWT}`],
    ["on a later line", `one\nauth=${JWT}\nthree`],
    ["tight against a dash before it", `id-${JWT}`],
    ["tight against an underscore before it", `id_${JWT}`],
    ["tight against a letter or a digit before it", `x9${JWT}`],
    ["after a long run of eyJ pieces that are no token", `${"eyJaaaaaaaa-".repeat(400)}${JWT}`],
    ["after a long run of other text", `${long} ${JWT}`],
    ["twice in a row", `${JWT} ${JWT}`],
    ["twice with a dot between", `${JWT}.${JWT}`],
    ["twice with a dash between", `${JWT}-${JWT}`],
    ["after a token-like word that takes its first segment", `_eyJaaaaaaaa-.${JWT}`],
  ])("a JWT is cut %s", (_where, text) => {
    const out = scrubSecretValues(text);
    expect(out).not.toContain("eyJhbGciOiJI");
    expect(out).not.toContain("SflKxwRJSMeK");
  });

  it.each(LONG_RUN_UNITS)("takes time in step with the length of a run of %j", (unit) => {
    expect(growthOverFourfold(scrubSecretValues, unit)).toBeLessThan(8);
  });

  it.each(LONG_RUN_TAILS)("takes time in step with the length of a run of %j that ends in %j", (unit, tail) => {
    expect(growthOverFourfold(scrubSecretValues, unit, 1024, tail)).toBeLessThan(8);
  });
});
