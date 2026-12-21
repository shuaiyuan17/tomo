/** Shared with the web page, so no Node import here. */
export const MAX_SPACES = 50;
export const MAX_SPACE_TITLE_CHARS = 60;
/** All of it goes into every turn's prompt. */
export const MAX_SPACE_INSTRUCTIONS_BYTES = 32 * 1024;
/** A ZWJ family or a flag with tags runs long; past this it is no single emoji. */
const MAX_SPACE_ICON_UNITS = 32;

/**
 * A space's icon: exactly one emoji (one grapheme that is a pictograph, a
 * flag or a keycap), nothing else around it.
 */
export function isSpaceIcon(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.length > MAX_SPACE_ICON_UNITS) return false;
  if (/[\s\p{Cc}]/u.test(value)) return false;
  if ([...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)].length !== 1) return false;
  return /\p{Extended_Pictographic}/u.test(value) || /^\p{Regional_Indicator}{2}$/u.test(value) || /^[#*0-9]\uFE0F?\u20E3$/u.test(value);
}

/** The picker's starting set (with the default, three rows of eight); any single emoji can be typed instead. */
export const SPACE_ICON_CHOICES: readonly string[] = ["✍️", "📝", "💼", "📚", "🎨", "🧠", "💡", "🔧", "🧪", "📈", "💬", "🌍", "✈️", "🍳", "🏃", "🎵", "🏠", "💰", "❤️", "🐱", "🌱", "⭐", "🚀"];
