/**
 * The port of the web process a browser test started.
 *
 * `WebSupervisor.start()` resolves once its child is ready, or once the child
 * has missed its startup deadline (3 s) and been killed, after which the
 * supervisor starts another. On a loaded runner the first can miss it, and a
 * test that reads `status().port` straight away navigates to
 * `http://127.0.0.1:null`. This waits for the port instead.
 */
import { expect } from "vitest";

export async function webPort(supervisor: { status(): { port: number | null } }, timeout = 12_000): Promise<number> {
  await expect.poll(() => supervisor.status().port, { timeout, interval: 50 }).not.toBeNull();
  return supervisor.status().port!;
}
