import { z } from "zod";

/** What the app registers. `key`: the 32 bytes its notifications are sealed with; `kid` names it on the phone. */
export const pushDeviceSchema = z.object({
  token: z.string().regex(/^(?:[0-9a-fA-F]{2}){16,128}$/).transform((token) => token.toLowerCase()),
  env: z.enum(["production", "development"]),
  kid: z.string().regex(/^[0-9a-fA-F]{16}$/),
  key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
}).strict();
export const pushDeviceTokenSchema = pushDeviceSchema.pick({ token: true });
export type PushDevice = z.infer<typeof pushDeviceSchema>;
