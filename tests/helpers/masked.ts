const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `now` shows nothing that `before` hides: it is `before` with more of it
 * masked. Both are one text with spans replaced by a mark (`marks`, as a
 * pattern's source). Every piece `now` kept must lie, in order, in text
 * `before` kept; a mark of `now` may stand for anything, a mark of `before`
 * only under a mark of `now`.
 */
export function showsNoMore(now: string, before: string, marks: string): boolean {
  const hidden = before.split(new RegExp(marks, "g")).join("\u0000");
  return new RegExp(`^${now.split(new RegExp(marks, "g")).map(escaped).join("[^]*")}$`).test(hidden);
}
