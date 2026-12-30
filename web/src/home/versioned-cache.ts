/**
 * What the room loaded from files, kept while the room is open, by file name
 * and version. The room is built again on every read of /home (about once a
 * minute); a file that did not change is neither fetched nor read again for
 * that. One whose load failed is not kept, so the next build asks again.
 * What is let go of (a newer version came, the scene no longer uses it, the
 * room closed) is handed to `release`.
 */
export class VersionedCache<T> {
  private kept = new Map<string, { version: string; item: Promise<T> }>();

  constructor(private readonly load: (name: string, version: string) => Promise<T>, private readonly release: (item: T) => void) {}

  get(name: string, version: string): Promise<T> {
    let entry = this.kept.get(name);
    if (entry?.version !== version) {
      if (entry) this.drop(entry.item);
      const made = { version, item: this.load(name, version) };
      entry = made;
      this.kept.set(name, made);
      made.item.catch(() => { if (this.kept.get(name) === made) this.kept.delete(name); });
    }
    return entry.item;
  }

  /** Lets go of everything the scene about to be built does not use. */
  keepOnly(names: ReadonlySet<string>): void {
    for (const [name, entry] of this.kept) if (!names.has(name)) { this.kept.delete(name); this.drop(entry.item); }
  }

  clear(): void { this.keepOnly(new Set()); }

  private drop(item: Promise<T>): void { item.then((loaded) => this.release(loaded), () => {}); }
}
