import { z } from "zod";

/**
 * Imported first, before any schema is made: zod otherwise tries
 * `new Function` as an object schema is built, which the page's policy
 * refuses (and reports as a violation).
 */
z.config({ jitless: true });
