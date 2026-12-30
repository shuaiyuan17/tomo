import { createHash } from "node:crypto";

export function webSessionId(key: string): string {
  return createHash("sha256").update(key).digest("base64url");
}

/**
 * The `meta.sessionKey` a browser upload is filed under (channels/imageStore.ts):
 * the owner's conversation, or the project it was sent in, so a history page
 * shows a conversation only its own uploads.
 */
export function webUploadKey(spaceId?: string): string {
  return spaceId === undefined ? "web_owner" : `web_space_${spaceId}`;
}
