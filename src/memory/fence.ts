/** What renders as nothing, or as part of the character before it: a reader looks past them. */
const UNSEEN_RE = /[\p{Default_Ignorable_Code_Point}\p{M}]/gu;
/** Characters that pass for `~` on the page (U+FF5E folds to `~` under NFKC; U+02DC would fold to a space and a mark, so these go first). */
const TILDE_LIKE_RE = /[\u02DC\u2053\u223C\u223D\u301C]/g;

/**
 * A fence of `~` longer than any run of `~` in the text (at least three), so
 * the text cannot close it. A run is counted as a reader sees it: characters
 * that show as nothing are looked past, and look-alikes count as `~`, so no
 * line of the text can pass for the fence either.
 */
export function fenceFor(text: string): string {
  const seen = text.replace(TILDE_LIKE_RE, "~").normalize("NFKC").replace(UNSEEN_RE, "");
  let longest = 0;
  for (const m of seen.matchAll(/~+/g)) longest = Math.max(longest, m[0].length);
  return "~".repeat(Math.max(3, longest + 1));
}
