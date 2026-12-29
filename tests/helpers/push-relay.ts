import { createDecipheriv, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * A push relay and a phone in one, on this machine: takes what Tomo would send
 * to the real relay, and opens it with the key the phone registered. For the
 * tests, and by hand (`npx tsx tests/helpers/push-relay.ts`).
 */
export interface FakePhone { token: string; env: "production"; kid: string; key: string }
export interface ReceivedPush {
  kind: string;
  token: string;
  /** The request's body as it came, for what must not be in it. */
  raw: string;
  /** What the phone shows; undefined: nothing was sealed, or it did not open. */
  note?: { v: number; ts: number; body: string; title?: string; task?: string; space?: string };
}

export function fakePhone(): FakePhone {
  return { token: randomBytes(32).toString("hex"), env: "production", kid: randomBytes(8).toString("hex"), key: randomBytes(32).toString("base64") };
}

export function openSealed(enc: string, kind: string, phone: Pick<FakePhone, "kid" | "key">): ReceivedPush["note"] {
  const bytes = Buffer.from(enc, "base64");
  const opened = createDecipheriv("aes-256-gcm", Buffer.from(phone.key, "base64"), bytes.subarray(0, 12));
  opened.setAAD(Buffer.from(`tomo-push/1|${kind}|${phone.kid}`));
  opened.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([opened.update(bytes.subarray(12, -16)), opened.final()]).toString("utf8")) as ReceivedPush["note"];
}

export async function startFakeRelay(options: { port?: number; onPush?: (push: ReceivedPush) => void } = {}) {
  const key = `tpk_${randomBytes(32).toString("base64url")}`;
  const phones: FakePhone[] = [];
  const pushes: ReceivedPush[] = [];
  const relay = {
    key, phones, pushes,
    address: "",
    /** What it answers a push with: a status, or no answer at all. */
    answer: ((_push: ReceivedPush) => 200) as (push: ReceivedPush) => number | "silence",
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  const server = createServer((req, res) => {
    void (async () => {
      const reply = (status: number, body: object) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
      let raw = "";
      for await (const part of req) raw += String(part);
      if (req.headers.authorization !== `Bearer ${key}`) { reply(401, { error: "unauthorized" }); return; }
      if (req.method === "GET" && req.url === "/v1/check") { reply(200, { ok: true }); return; }
      if (req.method !== "POST" || req.url !== "/v1/push") { reply(404, {}); return; }
      const input = JSON.parse(raw) as { token: string; kind: string; kid?: string; enc?: string };
      const phone = phones.find((p) => p.token === input.token && p.kid === input.kid);
      const push: ReceivedPush = { kind: input.kind, token: input.token, raw, ...(phone && input.enc ? { note: openSealed(input.enc, input.kind, phone) } : {}) };
      const status = relay.answer(push);
      pushes.push(push);
      options.onPush?.(push);
      if (status === "silence") return;
      reply(status, status === 200 ? { ok: true } : status === 410 ? { error: "token_gone" } : { error: "apns", reason: "InternalServerError" });
    })();
  });
  await new Promise<void>((resolve) => { server.listen(options.port ?? 0, "127.0.0.1", resolve); });
  relay.address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return relay;
}

/** Log in to a running Tomo as the app does, register `phone`, and return a way to write to it. */
async function connectPhone(base: string, accessToken: string, phone: FakePhone): Promise<(text: string) => Promise<number>> {
  const api = { "x-tomo-request": "1", "sec-fetch-site": "same-origin", "x-tomo-client": "ios/0" };
  const login = await fetch(`${base}/api/v1/bootstrap?t=${accessToken}`, { headers: api });
  const boot = await login.json() as { csrfToken: string; epoch: string; push?: { available: boolean } };
  if (!boot.push?.available) throw new Error("This Tomo has no relay set (bootstrap has no push.available)");
  const write = (method: string, path: string, body: object) => fetch(`${base}/api/v1${path}`, { method, body: JSON.stringify(body), headers: {
    ...api, cookie: login.headers.get("set-cookie")!.split(";")[0]!, origin: base, "content-type": "application/json", "x-tomo-csrf": boot.csrfToken, "x-tomo-epoch": boot.epoch } });
  const registered = await write("PUT", "/push/device", phone);
  if (!registered.ok) throw new Error(`Registration refused: ${registered.status}`);
  return async (text) => (await write("POST", "/messages", { requestId: crypto.randomUUID(), text })).status;
}

async function main(): Promise<void> {
  const relay = await startFakeRelay({ port: Number(process.env.PORT ?? 0), onPush: ({ kind, note }) => {
    console.log(`\n[phone] ${kind}: ${note ? JSON.stringify(note) : "(nothing sealed for this phone)"}`);
  } });
  console.log(`Paste into \`tomo config\` → Push:\n\n  ${relay.address}#${relay.key}\n\nthen restart that Tomo.`);
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const base = (await input.question("Its web address (http://127.0.0.1:<port>): ")).trim().replace(/\/$/, "");
  const tokenFile = (await input.question("Path of its web-token file: ")).trim();
  const phone = fakePhone();
  relay.phones.push(phone);
  const write = await connectPhone(base, readFileSync(tokenFile, "utf8").trim(), phone);
  console.log("The phone is registered. What you type is sent as if from the app; `ok`, `410` or `502` sets what the relay answers.");
  for await (const line of input) {
    const text = line.trim();
    if (text === "ok") relay.answer = () => 200;
    else if (text === "410" || text === "502") relay.answer = () => Number(text);
    else if (text) console.log(`[phone] sent (${await write(text)})`);
  }
  await relay.close();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
