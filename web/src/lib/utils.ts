import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** `fade-*` is the page's own utility (styles.css): a later one replaces an earlier one, as `opacity-*` does. */
const twMerge = extendTailwindMerge<"fade">({ extend: { classGroups: { fade: [{ fade: [(value: string) => /^\d+$/.test(value)] }] } } });

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
