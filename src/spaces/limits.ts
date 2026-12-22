/** Shared with the web page, so no Node import here. */
export const MAX_SPACES = 50;
export const MAX_SPACE_TITLE_CHARS = 60;
/** All of it is in the space's prompt, sent afresh on every session it starts. */
export const MAX_SPACE_INSTRUCTIONS_BYTES = 32 * 1024;
/**
 * The line icons a space can have, in the picker's order (with the default,
 * three rows of eight). Tomo's own names, not lucide's: they are stored, so one
 * may be added but never renamed. The page draws them (`web/src/space-icon.tsx`).
 */
export const SPACE_ICON_NAMES = [
  "pen", "notebook", "briefcase", "book", "graduation", "palette", "brain",
  "lightbulb", "code", "wrench", "flask", "chart", "globe", "plane", "music",
  "utensils", "dumbbell", "wallet", "heart", "cat", "sprout", "star", "rocket",
] as const;
export type SpaceIconName = (typeof SPACE_ICON_NAMES)[number];

export function isSpaceIconName(value: unknown): value is SpaceIconName {
  return (SPACE_ICON_NAMES as readonly unknown[]).includes(value);
}

/** A bound on the input before the pattern runs; the longest RGI emoji sequences are about 15 UTF-16 units. */
const MAX_SPACE_EMOJI_UNITS = 32;
/** Unicode's recommended-for-general-interchange emoji, one sequence exactly (Node 24, Safari 17, Chrome 112). Built at run time: the `v` flag is past the compile target. */
const ONE_RGI_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");

export function isSpaceEmoji(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SPACE_EMOJI_UNITS && ONE_RGI_EMOJI.test(value);
}

/** What a space's icon may be set to: a line icon's name or exactly one RGI emoji (the store and the request schema both use this). */
export function isSpaceIcon(value: unknown): value is string {
  return isSpaceIconName(value) || isSpaceEmoji(value);
}
