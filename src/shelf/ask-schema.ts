import { z } from "zod";
import { SHELF_QUOTE_MAX } from "./quote.js";

/** What a message carries about the Shelf file it asks about: its path, and the passage selected in it. */
export const shelfAskSchema = z.object({
  path: z.string().min(1).max(512),
  quote: z.string().trim().min(1).max(SHELF_QUOTE_MAX).optional(),
}).strict();
