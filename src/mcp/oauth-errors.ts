/**
 * Why an MCP OAuth sign-in or token refresh failed, as a fixed kind of ours.
 *
 * NOTHING THE PROVIDER WROTE LEAVES src/mcp/oauth.ts. Its error fields, the
 * body of an answer (which a JSON parse error quotes) and the addresses in its
 * metadata can hold request details or credentials, and a failure is written
 * to the log, sent to the owner's chat and shown in `/mcp`. An McpOAuthError
 * carries the kind, the HTTP status and a system error code, and no `cause`:
 * the logger prints an error's cause and its own properties.
 */
export type McpOAuthFailure =
  | "access_denied"
  | "invalid_client"
  | "invalid_grant"
  | "invalid_scope"
  | "request_refused"
  | "unavailable"
  | "discovery_failed"
  | "client_registration"
  | "bad_response"
  | "bad_callback"
  | "timed_out"
  | "callback_listener"
  | "token_store"
  | "link_not_sent"
  | "incomplete"
  | "other";

/** English, for logs; what the owner reads is in `i18n/error-detail.ts`. */
const MESSAGES: Record<McpOAuthFailure, string> = {
  access_denied: "access denied at the provider",
  invalid_client: "the provider does not accept Tomo's client (invalid client)",
  invalid_grant: "the sign-in expired or was revoked (invalid grant)",
  invalid_scope: "the provider does not accept the requested scopes (invalid scope)",
  request_refused: "the provider refused the sign-in request",
  unavailable: "the provider could not be reached or is having trouble",
  discovery_failed: "the provider's OAuth settings could not be found",
  client_registration: "Tomo could not register as a client with the provider",
  bad_response: "the provider sent an answer Tomo could not use",
  bad_callback: "the browser came back without a usable sign-in code",
  timed_out: "nobody finished the sign-in in time",
  callback_listener: "Tomo could not listen on the redirect address",
  token_store: "Tomo could not read or write its saved sign-ins",
  link_not_sent: "the sign-in link could not be sent",
  incomplete: "the sign-in ended before it was complete",
  other: "another error",
};

export interface McpOAuthErrorDetail {
  /** The configured server it happened to. */
  server?: string;
  /** The HTTP status of the provider's answer. */
  status?: number;
  /** A system error code (ECONNREFUSED, EACCES), never a provider's. */
  code?: string;
}

export class McpOAuthError extends Error {
  readonly server?: string;
  readonly status?: number;
  readonly code?: string;

  constructor(readonly kind: McpOAuthFailure, { server, status, code }: McpOAuthErrorDetail = {}) {
    const facts = [status && `HTTP ${status}`, code].filter(Boolean).join(", ");
    super(`MCP OAuth: ${MESSAGES[kind]}${facts && ` (${facts})`}`);
    this.name = "McpOAuthError";
    this.server = server;
    this.status = status;
    this.code = code;
  }
}

/** The error codes of RFC 6749 §4.1.2.1 and §5.2 (and RFC 8707's `invalid_target`). Anything else is "other". */
const PROVIDER_CODES = new Map<string, McpOAuthFailure>([
  ["access_denied", "access_denied"],
  ["invalid_client", "invalid_client"],
  ["invalid_grant", "invalid_grant"],
  ["invalid_scope", "invalid_scope"],
  ["invalid_request", "request_refused"],
  ["invalid_target", "request_refused"],
  ["unauthorized_client", "request_refused"],
  ["unsupported_grant_type", "request_refused"],
  ["unsupported_response_type", "request_refused"],
  ["server_error", "unavailable"],
  ["temporarily_unavailable", "unavailable"],
]);

/** The kind for a provider's `error` value. Only an exact, known code counts; its text is never kept. */
export function failureFromProviderCode(code: string): McpOAuthFailure {
  return PROVIDER_CODES.get(code) ?? "other";
}

/** A system error's code, or its cause's (`fetch failed` has it there). Anything not shaped like one is dropped. */
export function systemErrorCode(err: unknown): string | undefined {
  for (const value of [err, err instanceof Error ? err.cause : undefined]) {
    const code = value instanceof Error ? (value as NodeJS.ErrnoException).code : undefined;
    if (typeof code === "string" && /^(?:E[A-Z0-9]+|UND_ERR_[A-Z_]+|ERR_[A-Z_]+|[A-Z]+_[A-Z_]*CERT[A-Z_]*)$/.test(code)) return code;
  }
  return undefined;
}

/**
 * Any failure of one server's sign-in or refresh as an McpOAuthError naming
 * that server. The last stop before a failure leaves the OAuth module: what
 * was not classified where it happened keeps only its system error code.
 */
export function toMcpOAuthError(err: unknown, server: string): McpOAuthError {
  if (err instanceof McpOAuthError) return new McpOAuthError(err.kind, { server, status: err.status, code: err.code });
  const code = systemErrorCode(err);
  const { syscall, path } = (err instanceof Error ? err : {}) as NodeJS.ErrnoException;
  // The only files this flow touches are the token store's, the only socket it opens the callback listener's.
  const kind = syscall === "listen" ? "callback_listener" : path !== undefined || err instanceof SyntaxError ? "token_store" : "other";
  return new McpOAuthError(kind, { server, code });
}
