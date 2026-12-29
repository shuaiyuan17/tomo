import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** The type scale (`--text-*` in styles.css). Unnamed here, `text-ui` would pass for a colour and `text-muted-foreground` after it would drop it. */
export const TEXT_SIZES = ["micro", "meta", "ui", "body", "prose", "title", "heading", "figure"] as const;

/** `fade-*` is the page's own utility (styles.css): a later one replaces an earlier one, as `opacity-*` does. */
const twMerge = extendTailwindMerge<"fade">({ extend: { theme: { text: [...TEXT_SIZES], tracking: ["caps"] }, classGroups: { fade: [{ fade: [(value: string) => /^\d+$/.test(value)] }] } } });

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
