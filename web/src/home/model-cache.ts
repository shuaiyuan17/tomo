import type { LoadedModel } from "./three/resources.js";

/**
 * The room's parsed models, kept while the room is open, by file name and
 * version. The room is built again on every read of /home; a model whose
 * file did not change is neither fetched nor parsed again for that. One
 * whose load failed is not kept, so the next build asks again.
 */
export class ModelCache {
  private kept = new Map<string, { version: string; model: Promise<LoadedModel> }>();

  constructor(private readonly load: (name: string, version: string) => Promise<LoadedModel>) {}

  /** The model for a scene: the scene may dispose what it is handed, the cache keeps the objects. */
  get(name: string, version: string): Promise<LoadedModel> {
    let entry = this.kept.get(name);
    if (entry?.version !== version) {
      if (entry) release(entry.model);
      const made = { version, model: this.load(name, version) };
      entry = made;
      this.kept.set(name, made);
      made.model.catch(() => { if (this.kept.get(name) === made) this.kept.delete(name); });
    }
    return entry.model.then((model) => ({ triangles: model.triangles, instance: () => model.instance(), dispose: () => {} }));
  }

  /** Lets go of every model the scene about to be built does not draw. */
  keepOnly(names: ReadonlySet<string>): void {
    for (const [name, entry] of this.kept) if (!names.has(name)) { this.kept.delete(name); release(entry.model); }
  }

  clear(): void { this.keepOnly(new Set()); }
}

function release(model: Promise<LoadedModel>): void { model.then((loaded) => loaded.dispose(), () => {}); }
