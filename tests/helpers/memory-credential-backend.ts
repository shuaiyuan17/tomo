import type { CredentialBackend } from "../../src/credentials/store.js";

/** A credential store in memory, in place of the keychain. */
export class MemoryBackend implements CredentialBackend {
  readonly items = new Map<string, string>();
  async put(name: string, value: string): Promise<void> {
    this.items.set(name, value);
  }
  async get(name: string): Promise<string | null> {
    return this.items.get(name) ?? null;
  }
}
