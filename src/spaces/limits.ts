/** Shared with the web page, so no Node import here. */
export const MAX_SPACES = 50;
export const MAX_SPACE_TITLE_CHARS = 60;
/** All of it is in the space's prompt, sent afresh on every session it starts. */
export const MAX_SPACE_INSTRUCTIONS_BYTES = 32 * 1024;
/** A bound on the input before the pattern runs; the longest RGI emoji sequences are about 15 UTF-16 units. */
const MAX_SPACE_ICON_UNITS = 32;
/** Unicode's recommended-for-general-interchange emoji, one sequence exactly (Node 24, Safari 17, Chrome 112). Built at run time: the `v` flag is past the compile target. */
const ONE_RGI_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");

/** A space's icon: exactly one RGI emoji, nothing else (the store, the request schema and the page all use this). */
export function isSpaceIcon(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SPACE_ICON_UNITS && ONE_RGI_EMOJI.test(value);
}

/** The picker's starting set (with the default, three rows of eight); any single emoji can be typed instead. */
export const SPACE_ICON_CHOICES: readonly string[] = ["✍️", "📝", "💼", "📚", "🎨", "🧠", "💡", "🔧", "🧪", "📈", "💬", "🌍", "✈️", "🍳", "🏃", "🎵", "🏠", "💰", "❤️", "🐱", "🌱", "⭐", "🚀"];
