/** A fence of `~` longer than any run of `~` in the text (at least three), so the text cannot close it. */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/~+/g)) longest = Math.max(longest, m[0].length);
  return "~".repeat(Math.max(3, longest + 1));
}
