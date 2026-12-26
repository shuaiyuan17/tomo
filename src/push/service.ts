import { setTimeout as sleep } from "node:timers/promises";
import { RELAY_CREDENTIAL, splitRelayLine } from "../config/push.js";
import type { CredentialBackend } from "../credentials/store.js";
import { log } from "../logger.js";
import type { PushDevice } from "./device.js";
import { PushDevices } from "./devices.js";
import { WebPresence } from "./presence.js";
import { deviceLabel, pushToDevice, type PushOutcome } from "./relay.js";
import { withoutMarkdown, type PushNote } from "./seal.js";

/** A keychain that did not answer is asked again after this. */
const KEY_RETRY_MS = 60_000;
/** A try not done by then counts as failed; the first one includes the keychain. */
export const PUSH_TIMEOUT_MS = 5_000;
/** A phone whose first try failed gets its only other one after this. */
const PUSH_RETRY_MS = 1_000;

/** What became of a push to one phone. */
export interface PhoneResult { device: string; outcome: PushOutcome; tries: number }

/**
 * Notifications to Tomo for iOS, through the relay `push.relay` names. Without
 * a relay, its key or a registered phone there is no push, and nothing else in
 * Tomo changes.
 */
export class PushService {
  private readonly devices: PushDevices;
  readonly presence = new WebPresence();
  /** undefined: not read yet (counts as there); null: missing or unreadable. */
  private key: string | null | undefined;
  private retryAt = Number.POSITIVE_INFINITY;
  private loading: Promise<void> | undefined;

  constructor(private readonly deps: {
    relay: string | null;
    keys: Pick<CredentialBackend, "get">;
    devicesPath: string;
  }) {
    this.devices = new PushDevices(deps.devicesPath);
    if (deps.relay) void this.loadKey(deps.relay);
  }

  /** Can this Tomo push at all? What the app's switch depends on. */
  available(): boolean {
    if (this.deps.relay && this.key === null && Date.now() >= this.retryAt) void this.loadKey(this.deps.relay);
    return !!this.deps.relay && this.key !== null;
  }

  /** Is there a phone to push to? */
  ready(): boolean {
    return this.available() && this.devices.list().length > 0;
  }

  register(device: PushDevice): void {
    this.devices.save(device);
  }

  unregister(token: string): void {
    this.devices.remove(token);
  }

  /** To every phone, `body` as markdown, and what became of it on each; empty when nothing could be tried. Never throws. */
  async push(message: PushNote, giveUp: AbortSignal): Promise<PhoneResult[]> {
    const address = this.deps.relay;
    if (!address) return [];
    const deadline = AbortSignal.any([giveUp, AbortSignal.timeout(PUSH_TIMEOUT_MS)]);
    if (this.loading) await Promise.race([this.loading, aborted(deadline)]);
    const key = this.key;
    if (!key) return [];
    const note = { ...message, body: withoutMarkdown(message.body) };
    return Promise.all(this.devices.list().map(async (first) => {
      let device = first;
      let tries = 1;
      let outcome = await pushToDevice({ address, key }, device, note, deadline);
      if (outcome === "failed" && await pause(PUSH_RETRY_MS, giveUp)) {
        // Meanwhile it may have registered a new key, or switched notifications off.
        const now = this.devices.list().find((d) => d.token === first.token);
        if (now) {
          device = now;
          tries = 2;
          outcome = await pushToDevice({ address, key }, device, note, AbortSignal.any([giveUp, AbortSignal.timeout(PUSH_TIMEOUT_MS)]));
        } else outcome = "gone";
      }
      if (outcome === "gone") {
        try { this.devices.remove(device.token, device.kid); } catch (err) { log.warn({ err }, "Push: a device that is gone could not be removed"); }
      }
      return { device: deviceLabel(device), outcome, tries };
    }));
  }

  private loadKey(relay: string): Promise<void> {
    return this.loading ??= this.deps.keys.get(RELAY_CREDENTIAL).then((line) => {
      const saved = line === null ? undefined : splitRelayLine(line);
      const key = saved?.relay === relay ? saved.key : null;
      this.key = key;
      this.retryAt = Number.POSITIVE_INFINITY;
      if (key === null) log.warn("Push is off: the relay's key is not in the keychain (set it again with `tomo config`)");
    }, () => {
      this.key = null;
      this.retryAt = Date.now() + KEY_RETRY_MS;
      log.warn("Push is off for now: the keychain did not give the relay's key");
    }).finally(() => { this.loading = undefined; });
  }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** False when `signal` cut it short. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return sleep(ms, true, { signal }).catch(() => false);
}
