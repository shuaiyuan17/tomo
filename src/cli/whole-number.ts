import { InvalidArgumentError } from "commander";

/**
 * A commander option that takes a whole number. Not `parseInt`: that reads
 * "2k" as 2 and "big" as NaN, and a size limit of either lets everything through.
 */
export function wholeNumber(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError("Give a whole number, digits only.");
  return Number(value);
}
