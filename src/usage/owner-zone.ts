import { join } from "node:path";
import type { OwnerConfig } from "../owner.js";
import { findPersonByName, loadPeople, personTimeZone } from "../people.js";
import { systemTimeZone } from "./local-time.js";

/** The owner's public people record, else this machine's zone. Read per call (they travel). Never throws. */
export function ownerTimeZone(owner: OwnerConfig | undefined, workspaceDir: string | undefined): string {
  if (owner && workspaceDir) {
    try {
      const people = loadPeople({ includePrivate: false, dirs: { publicDir: join(workspaceDir, "memory", "people"), privateDir: join(workspaceDir, "memory", "private", "people") } });
      const zone = personTimeZone(findPersonByName(people, owner.name) ?? (owner.displayName ? findPersonByName(people, owner.displayName) : undefined));
      if (zone) return zone;
    } catch { /* fall back */ }
  }
  return systemTimeZone();
}
