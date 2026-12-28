import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePushSettings, RELAY_CREDENTIAL, splitRelayLine } from "../src/config/push.js";
import { issues } from "../src/config/validate.js";
import { saveRelay } from "../src/cli/config/push.js";
import { CONFIG_PATH, saveConfig } from "../src/cli/config/shared.js";
import { MemoryBackend } from "./helpers/memory-credential-backend.js";
import { log } from "../src/logger.js";
import { PushDevices } from "../src/push/devices.js";
import { PRESENCE_TTL_MS, WebPresence } from "../src/push/presence.js";
import { PUSH_TIMEOUT_MS, PushService } from "../src/push/service.js";
import { fakePhone, startFakeRelay } from "./helpers/push-relay.js";

let dir: string;
let relay: Awaited<ReturnType<typeof startFakeRelay>>;
const never = new AbortController().signal;
const outcomes = async (sent: ReturnType<PushService["push"]>) => (await sent).map((phone) => phone.outcome);
beforeEach(async () => { dir = mkdtempSync(join(tmpdir(), "tomo-push-")); relay = await startFakeRelay(); });
afterEach(async () => { await relay.close(); rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

const devicesPath = () => join(dir, "data", "push-devices.json");
async function service(phones = 1): Promise<PushService> {
  const keys = new MemoryBackend();
  await keys.put(RELAY_CREDENTIAL, `${relay.address}#${relay.key}`);
  const push = new PushService({ relay: relay.address, keys, devicesPath: devicesPath() });
  for (let i = 0; i < phones; i++) { const phone = fakePhone(); relay.phones.push(phone); push.register(phone); }
  return push;
}

describe("the registered phones", () => {
  it("are kept in a private file, one entry per token, the latest registration first to stay", () => {
    const devices = new PushDevices(devicesPath());
    const phones = Array.from({ length: 9 }, fakePhone);
    for (const phone of phones.slice(0, 8)) devices.save(phone);
    devices.save({ ...phones[0]!, kid: "ffffffffffffffff" });
    devices.save(phones[8]!);

    const tokens = new PushDevices(devicesPath()).list().map((d) => d.token);
    expect(tokens).toEqual([...phones.slice(2, 8), phones[0]!, phones[8]!].map((p) => p.token));
    expect(new PushDevices(devicesPath()).list().find((d) => d.token === phones[0]!.token)?.kid).toBe("ffffffffffffffff");
    expect(statSync(devicesPath()).mode & 0o777).toBe(0o600);
  });

  it("are not written over when their file cannot be read", () => {
    new PushDevices(devicesPath()).save(fakePhone());
    writeFileSync(devicesPath(), "{ damaged");
    const devices = new PushDevices(devicesPath());
    expect(devices.list()).toEqual([]);
    expect(() => devices.save(fakePhone())).toThrow();
    expect(readFileSync(devicesPath(), "utf8")).toBe("{ damaged");
  });
});

describe("PushService", () => {
  it("sends each phone the note sealed with its own key, and nothing readable to the relay", async () => {
    const push = await service(2);
    await expect(outcomes(push.push({ kind: "message", body: "The **build** is green" }, never))).resolves.toEqual(["sent", "sent"]);
    expect(relay.pushes.map((p) => p.note?.body)).toEqual(["The build is green", "The build is green"]);
    for (const { raw } of relay.pushes) {
      expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(["enc", "env", "kid", "kind", "token"]);
      expect(raw).not.toContain("build");
    }
  });

  it("sends no sealed part when there is nothing to say", async () => {
    const push = await service();
    await push.push({ kind: "message", body: "" }, never);
    expect(Object.keys(JSON.parse(relay.pushes[0]!.raw) as object).sort()).toEqual(["env", "kind", "token"]);
  });

  it("forgets a phone that is gone", async () => {
    const push = await service(2);
    const [gone, here] = relay.phones;
    relay.answer = ({ token }) => (token === gone!.token ? 410 : 200);
    await expect(outcomes(push.push({ kind: "message", body: "hi" }, never))).resolves.toEqual(["gone", "sent"]);
    expect(new PushDevices(devicesPath()).list().map((d) => d.token)).toEqual([here!.token]);
  });

  it("keeps a phone that registered a new key while the old one's push was on its way", async () => {
    const push = await service();
    const phone = relay.phones[0]!;
    relay.answer = () => { push.register({ ...phone, kid: "eeeeeeeeeeeeeeee" }); return 410; };
    await expect(outcomes(push.push({ kind: "message", body: "hi" }, never))).resolves.toEqual(["gone"]);
    expect(push.ready()).toBe(true);
  });

  it.each([[401, "refused", 1], [502, "failed", 2]] as const)("on %i: %s after %i, and the phone stays", async (status, outcome, tries) => {
    const push = await service();
    relay.answer = () => status;
    const device = relay.phones[0]!.token.slice(0, 8);
    await expect(push.push({ kind: "message", body: "hi" }, never)).resolves.toEqual([{ device, outcome, tries }]);
    expect(relay.pushes).toHaveLength(tries);
    expect(push.ready()).toBe(true);
  });

  it("tries again only the phone that failed", async () => {
    const push = await service(2);
    const [here, flaky] = relay.phones.map((phone) => phone.token);
    relay.answer = ({ token }) => (token === flaky && !relay.pushes.some((p) => p.token === flaky) ? 502 : 200);
    await expect(push.push({ kind: "message", body: "hi" }, never)).resolves.toEqual([
      { device: here!.slice(0, 8), outcome: "sent", tries: 1 }, { device: flaky!.slice(0, 8), outcome: "sent", tries: 2 }]);
    expect(relay.pushes.filter((p) => p.token === here)).toHaveLength(1);
  });

  it("tries again with the key the phone has by then, and not one that switched them off", async () => {
    const push = await service(2);
    const [renewed, left] = relay.phones as [ReturnType<typeof fakePhone>, ReturnType<typeof fakePhone>];
    const fresh = { ...fakePhone(), token: renewed.token };
    relay.phones.push(fresh);
    relay.answer = ({ token }) => {
      if (relay.pushes.filter((p) => p.token === token).length) return 200;
      if (token === left.token) push.unregister(token); else push.register(fresh);
      return 502;
    };
    await expect(outcomes(push.push({ kind: "message", body: "hi" }, never))).resolves.toEqual(["sent", "gone"]);
    expect(relay.pushes).toHaveLength(3);
    expect((JSON.parse(relay.pushes[2]!.raw) as { kid: string }).kid).toBe(fresh.kid);
    expect(push.ready()).toBe(true);
  });

  it("gives up on a silent relay when told to", async () => {
    const push = await service();
    relay.answer = () => "silence";
    const giveUp = new AbortController();
    const sent = push.push({ kind: "message", body: "hi" }, giveUp.signal);
    await vi.waitFor(() => expect(relay.pushes).toHaveLength(1));
    giveUp.abort();
    await expect(sent).resolves.toMatchObject([{ outcome: "failed", tries: 1 }]);
  });

  it("does not wait longer for a keychain that does not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const late = new AbortController();
      setTimeout(() => late.abort(), ms);
      return late.signal;
    });
    try {
      const stuck = new PushService({ relay: relay.address, keys: { get: () => new Promise(() => {}) }, devicesPath: devicesPath() });
      stuck.register(fakePhone());
      const slow = stuck.push({ kind: "message", body: "hi" }, never);
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS);
      await expect(slow).resolves.toEqual([]);

      const giveUp = new AbortController();
      const stopped = stuck.push({ kind: "message", body: "hi" }, giveUp.signal);
      giveUp.abort();
      await expect(stopped).resolves.toEqual([]);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("logs a relay's error only when it is a word, never the key sent back", async () => {
    const lines: unknown[] = [];
    vi.spyOn(log, "warn").mockImplementation((...args: unknown[]) => { lines.push(args[0]); });
    const push = await service();
    const answers = [{ error: "apns", reason: "TooManyRequests" }, { error: relay.key, reason: `Bearer ${relay.key}` }, { error: { a: 1 } }];
    for (const answer of answers) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(answer, { status: 400 }));
      await push.push({ kind: "message", body: "hi" }, never);
    }
    const other = "(not a word)";
    expect(lines).toEqual([
      expect.objectContaining({ error: "apns", reason: "TooManyRequests" }), expect.objectContaining({ error: other, reason: other }), expect.objectContaining({ error: other, reason: undefined })]);
    expect(JSON.stringify(lines)).not.toContain(relay.key);
  });

  it("logs neither text, key nor a whole token", async () => {
    const lines: unknown[] = [];
    for (const level of ["info", "warn", "error"] as const) vi.spyOn(log, level).mockImplementation((...args: unknown[]) => { lines.push(args); });
    const push = await service();
    for (const status of [410, 400]) {
      push.register(relay.phones[0]!);
      relay.answer = () => status;
      await push.push({ kind: "message", body: "secret plans" }, never);
    }
    const text = JSON.stringify(lines);
    expect(lines).toHaveLength(2);
    for (const secret of ["secret plans", relay.key, relay.phones[0]!.key, relay.phones[0]!.token]) expect(text).not.toContain(secret);
  });

  it("is off without a relay (the keychain is not even asked), and without the relay's key", async () => {
    const keys = { get: vi.fn(async () => null) };
    const off = new PushService({ relay: null, keys, devicesPath: devicesPath() });
    expect(off.available()).toBe(false);
    expect(keys.get).not.toHaveBeenCalled();

    const keyless = new PushService({ relay: relay.address, keys, devicesPath: devicesPath() });
    keyless.register(fakePhone());
    await vi.waitFor(() => expect(keyless.available()).toBe(false));
    expect(keyless.ready()).toBe(false);
    await expect(keyless.push({ kind: "message", body: "hi" }, never)).resolves.toEqual([]);
    expect(relay.pushes).toEqual([]);
  });
});

describe("web presence", () => {
  it("holds for 45 seconds after a page's last report, and ends at once when that page says so", () => {
    let now = 1_000;
    const presence = new WebPresence(() => now);
    expect(presence.active()).toBe(false);
    presence.report("a", true);
    now += PRESENCE_TTL_MS - 1;
    expect(presence.active()).toBe(true);
    now += 1;
    expect(presence.active()).toBe(false);
    expect(PRESENCE_TTL_MS).toBe(45_000);

    presence.report("a", true);
    presence.report("b", true);
    presence.report("a", false);
    expect(presence.active()).toBe(true);
    presence.report("b", false);
    expect(presence.active()).toBe(false);
  });
});

describe("the relay's address and key", () => {
  it("splits the pasted line; https only, but for this machine", () => {
    const key = "tpk_" + "k".repeat(43);
    expect(splitRelayLine(` https://relay.example.com/#${key} `)).toEqual({ relay: "https://relay.example.com", key });
    expect(splitRelayLine(`http://127.0.0.1:8080#${key}`)?.relay).toBe("http://127.0.0.1:8080");
    for (const bad of [`http://relay.example.com#${key}`, `https://relay.example.com/path#${key}`, `https://u:p@relay.example.com#${key}`,
      "https://relay.example.com", "https://relay.example.com#nope", `relay.example.com#${key}`]) expect(splitRelayLine(bad), bad).toBeUndefined();
  });

  it("refuses to start on an address it cannot use, without printing a key pasted into config.json", () => {
    const before = issues.length;
    expect(parsePushSettings(undefined)).toEqual({ relay: null });
    expect(parsePushSettings({ relay: "https://relay.example.com" })).toEqual({ relay: "https://relay.example.com" });
    expect(issues).toHaveLength(before);
    expect(parsePushSettings({ relay: `https://relay.example.com#${relay.key}` })).toEqual({ relay: null });
    expect(issues).toHaveLength(before + 1);
    expect(issues.at(-1)).toContain("push.relay");
    expect(issues.at(-1)).not.toContain(relay.key);
    issues.length = before;
  });

  it("saves the address in config.json and the key in the keychain, only once the relay takes the key", async () => {
    saveConfig({ model: "opus" });
    const keys = new MemoryBackend();
    await expect(saveRelay("nonsense", keys)).resolves.toContain("not a relay line");
    await expect(saveRelay(`${relay.address}#tpk_${"x".repeat(43)}`, keys)).resolves.toContain("does not accept");
    await expect(saveRelay(`http://127.0.0.1:9#${relay.key}`, keys)).resolves.toContain("could not be reached");
    expect(readFileSync(CONFIG_PATH, "utf8")).not.toContain("push");

    await expect(saveRelay(`${relay.address}#${relay.key}`, keys)).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(CONFIG_PATH, "utf8"))).toEqual({ model: "opus", push: { relay: relay.address } });
    const saved = new PushService({ relay: relay.address, keys, devicesPath: devicesPath() });
    const other = new PushService({ relay: "https://other.example.com", keys, devicesPath: devicesPath() });
    await vi.waitFor(() => expect([saved.available(), other.available()]).toEqual([true, false]));
    expect(existsSync(devicesPath())).toBe(false);
  });
});
