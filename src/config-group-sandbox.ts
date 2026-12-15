import { z } from "zod";

/** An extra directory for a group: absolute or `~`-rooted, no `..` segment,
 *  and neither `/` nor the home directory itself. */
export const extraPathSchema = z.string().refine((p) => {
  if (!p.startsWith("/") && p !== "~" && !p.startsWith("~/")) return false;
  if (p.split("/").includes("..")) return false;
  const trimmed = p.replace(/\/+$/, "");
  return trimmed !== "" && trimmed !== "~";
}, "must be an absolute (or ~/) path without `..`, and not / or ~ itself");

/** `groupSandbox` in config.json: read at start (config.ts) and when the file changes (permissions/sandbox-reload.ts). */
export const groupSandboxSchema = z.object({
  groups: z.record(z.string(), z.object({
    extraRead: z.array(extraPathSchema).default([]),
    extraWrite: z.array(extraPathSchema).default([]),
    unsandboxed: z.boolean().default(false),
    // "Always allow" records (src/permissions/config-grants.ts), by grant id:
    // what to revoke, and which request made it. The paths in extraRead /
    // extraWrite are what the sandbox applies; this is their provenance.
    grants: z.record(z.string(), z.object({
      path: z.string(),
      access: z.enum(["read", "write"]),
      requestId: z.string().optional(),
      at: z.string().optional(),
    })).optional(),
  })).default({}),
});

/** The older setting it is read with. */
export const groupShellAllowlistSchema = z.array(z.string());
