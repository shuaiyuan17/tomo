import { z } from "zod";

export const webConfigSchema = z.object({
  enabled: z.boolean().default(true),
  port: z.number().int().min(1).max(65535).default(9465),
  ownerIdentity: z.string().trim().min(1).optional(),
  /** Give the access token to the owner's own devices by their Tailscale identity (Serve). On unless false. */
  tailnetPairing: z.boolean().optional(),
  /** The owner's Tailscale login, instead of the login owning this machine's node. */
  tailnetOwner: z.string().trim().min(1).max(320).optional(),
  externalOrigin: z.string().refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value && url.hostname.endsWith(".ts.net")
        && !url.username && !url.password && !url.hostname.includes("*");
    } catch { return false; }
  }, "expected an exact HTTPS Tailscale Serve origin").optional(),
});
export type WebConfig = z.infer<typeof webConfigSchema>;

/** Optional UI settings must never turn an otherwise valid daemon off. */
export function parseWebConfig(raw: unknown, diagnostic?: (message: string) => void): WebConfig {
  const result = webConfigSchema.safeParse(raw === undefined ? {} : raw);
  if (result.success) return result.data;
  diagnostic?.("Invalid web settings; Web UI disabled. Check web.enabled, web.port, web.ownerIdentity, web.externalOrigin, web.tailnetPairing, and web.tailnetOwner.");
  return { enabled: false, port: 9465 };
}
