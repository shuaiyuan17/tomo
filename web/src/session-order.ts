/**
 * The order of the session picker: the owner's own conversation (the main
 * session) always comes first, and every other session keeps the order the
 * catalog gave it. Returns a new array; the input is never mutated. With no
 * owner, or an owner id that is not in the list, the order is unchanged.
 */
export function pinOwnerFirst<T extends { id: string }>(sessions: readonly T[], ownerId: string | null | undefined): T[] {
  const owner = ownerId ? sessions.find((s) => s.id === ownerId) : undefined;
  if (!owner) return [...sessions];
  return [owner, ...sessions.filter((s) => s !== owner)];
}

/** What the conversation beside Home or the Shelf can switch to: the owner's, then the spaces in the sidebar's order. A group picked in the sidebar is there while it shows, so the current one always is. */
export function panelSessions<T extends { id: string; kind: string }>(sessions: readonly T[], ownerId: string | null | undefined, current: string): T[] {
  return [...sessions.filter((s) => s.id === ownerId), ...sessions.filter((s) => s.kind !== "space" && s.id === current && s.id !== ownerId), ...sessions.filter((s) => s.kind === "space")];
}

/** What the conversation picker lists: every conversation but the spaces (they have their own sidebar section), the owner's first. */
export function pickerSessions<T extends { id: string; kind: string }>(sessions: readonly T[], ownerId: string | null | undefined): T[] {
  return pinOwnerFirst(sessions.filter((s) => s.kind !== "space"), ownerId);
}
