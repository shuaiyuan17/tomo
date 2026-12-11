/**
 * What `tomo doctor` may know about the stored MCP OAuth tokens: per store
 * key, whether a token is there, when it expires, whether it can be renewed.
 * Read-only, and never the tokens themselves (nor client secrets): the
 * summary has no field that could carry one.
 */
import { isEnoent, readFileBoundedSync } from "../fs-utils.js";

export interface OAuthTokenSummary {
  expiresAt?: number;
  hasRefreshToken: boolean;
  /** The issuer rejected the stored client: only a new sign-in helps. */
  clientRejected: boolean;
}

export type OAuthTokenStoreSummary =
  | { kind: "ok"; tokens: Record<string, OAuthTokenSummary> }
  /** The file is there but could not be read or parsed; `detail` names why, never its content. */
  | { kind: "unreadable"; detail: string };

/** A larger store is not read whole by doctor. */
const MAX_STORE_BYTES = 4 * 1024 * 1024;

/** Summarize the token store at `path`; a missing file is an empty store. Never throws. */
export function readOAuthTokenSummaries(path: string): OAuthTokenStoreSummary {
  let text: string;
  try {
    const read = readFileBoundedSync(path, MAX_STORE_BYTES);
    if (read.truncated) return { kind: "unreadable", detail: "too large" };
    text = read.text;
  } catch (err) {
    if (isEnoent(err)) return { kind: "ok", tokens: {} };
    return { kind: "unreadable", detail: (err as NodeJS.ErrnoException).code ?? "read failed" };
  }
  let store: unknown;
  try {
    store = JSON.parse(text);
  } catch {
    return { kind: "unreadable", detail: "not valid JSON" };
  }
  if (!isPlainObject(store)) return { kind: "unreadable", detail: "not the expected JSON object" };
  if (store.mcpOAuth === undefined) return { kind: "ok", tokens: {} };
  if (!isPlainObject(store.mcpOAuth)) return { kind: "unreadable", detail: "not the expected JSON object" };
  // fromEntries, not assignment: a key named "__proto__" stays a plain key.
  const tokens = Object.fromEntries(Object.entries(store.mcpOAuth).flatMap(([key, record]): Array<[string, OAuthTokenSummary]> => {
    if (!isPlainObject(record) || typeof record.accessToken !== "string" || record.accessToken === "") return [];
    return [[key, {
      ...(typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt) ? { expiresAt: record.expiresAt } : {}),
      hasRefreshToken: typeof record.refreshToken === "string" && record.refreshToken !== "",
      clientRejected: typeof record.clientRejectedAt === "number",
    }]];
  }));
  return { kind: "ok", tokens };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
