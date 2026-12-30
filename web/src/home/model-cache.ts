import type { LoadedModel } from "./three/resources.js";
import { VersionedCache } from "./versioned-cache.js";

/** The room's parsed models, kept by file name and version (versioned-cache.ts): a scene built again neither fetches nor parses a model whose file did not change. */
export class ModelCache {
  private readonly kept: VersionedCache<LoadedModel>;

  constructor(load: (name: string, version: string) => Promise<LoadedModel>) { this.kept = new VersionedCache(load, (model) => model.dispose()); }

  /** The model for a scene: the scene may dispose what it is handed, the cache keeps the objects. */
  get(name: string, version: string): Promise<LoadedModel> {
    return this.kept.get(name, version).then((model) => ({ triangles: model.triangles, instance: () => model.instance(), dispose: () => {} }));
  }

  /** Lets go of every model the scene about to be built does not draw. */
  keepOnly(names: ReadonlySet<string>): void { this.kept.keepOnly(names); }

  clear(): void { this.kept.clear(); }
}
