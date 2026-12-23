import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";
import { pushDeviceSchema, type PushDevice } from "./device.js";

const MAX_DEVICES = 8;
const fileSchema = z.object({ devices: z.array(pushDeviceSchema) });

/**
 * The phones that asked for notifications, least recently registered first.
 * Only the daemon reads or writes the file. One that cannot be read is left as
 * it is: no push, and a registration is refused.
 */
export class PushDevices {
  private devices: PushDevice[] | undefined;
  private warned = false;

  constructor(private readonly path: string) {}

  list(): readonly PushDevice[] {
    try {
      return this.load();
    } catch (err) {
      if (!this.warned) log.warn({ path: this.path, code: (err as NodeJS.ErrnoException).code }, "Push devices could not be read; nothing is pushed");
      this.warned = true;
      return [];
    }
  }

  /** The same token again replaces its entry. Throws when it could not be kept. */
  save(device: PushDevice): void {
    this.write([...this.load().filter((d) => d.token !== device.token), device].slice(-MAX_DEVICES));
  }

  /** `kid`: only while it is still registered under that key. */
  remove(token: string, kid?: string): void {
    const all = this.load();
    const left = all.filter((d) => d.token !== token || (kid !== undefined && d.kid !== kid));
    if (left.length !== all.length) this.write(left);
  }

  private load(): PushDevice[] {
    if (this.devices) return this.devices;
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      if (!isEnoent(err)) throw err;
      return this.devices = [];
    }
    return this.devices = fileSchema.parse(JSON.parse(text)).devices;
  }

  private write(devices: PushDevice[]): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(this.path, { version: 1, devices }, { mode: 0o600 });
    this.devices = devices;
  }
}
