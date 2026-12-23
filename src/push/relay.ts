import { errorMessage } from "../error-text.js";
import { log } from "../logger.js";
import type { PushDevice } from "./device.js";
import { seal, type PushNote } from "./seal.js";

/** Under this a push that does not come back counts as failed, and the chat is used instead. */
const PUSH_TIMEOUT_MS = 5_000;
const CHECK_TIMEOUT_MS = 10_000;

export type PushOutcome = "sent" | "gone" | "failed";

/** One push through the relay to one device. Never throws, never retries; logs neither text, key nor a whole token. */
export async function pushToDevice(relay: { address: string; key: string }, device: PushDevice, note: PushNote, giveUp: AbortSignal): Promise<PushOutcome> {
  const about = { kind: note.kind, device: device.token.slice(0, 8) };
  try {
    // With nothing to say (a reply that is only a picture) the phone shows its own fixed line.
    const sealed = note.body ? { kid: device.kid, enc: seal(note, device, Date.now()) } : {};
    const response = await fetch(`${relay.address}/v1/push`, {
      method: "POST",
      headers: { authorization: `Bearer ${relay.key}`, "content-type": "application/json" },
      body: JSON.stringify({ token: device.token, env: device.env, kind: note.kind, ...sealed }),
      redirect: "error",
      signal: AbortSignal.any([giveUp, AbortSignal.timeout(PUSH_TIMEOUT_MS)]),
    });
    if (response.ok) {
      void response.body?.cancel().catch(() => {});
      return "sent";
    }
    const answer = await response.json().catch(() => undefined) as { error?: unknown; reason?: unknown } | undefined;
    if (response.status === 410) {
      log.info(about, "Push: the device is gone");
      return "gone";
    }
    const word = (value: unknown) => (typeof value === "string" ? value.slice(0, 64) : undefined);
    log.warn({ ...about, status: response.status, error: word(answer?.error), reason: word(answer?.reason) }, "Push refused by the relay");
    return "failed";
  } catch (err) {
    log.warn({ ...about, error: errorMessage(err) }, "Push: the relay could not be reached");
    return "failed";
  }
}

/** Does the relay take this key? For `tomo config`, before it is saved. */
export async function checkRelay(address: string, key: string): Promise<"ok" | "refused" | "unreachable"> {
  try {
    const response = await fetch(`${address}/v1/check`, {
      headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok ? "ok" : response.status === 401 ? "refused" : "unreachable";
  } catch {
    return "unreachable";
  }
}
