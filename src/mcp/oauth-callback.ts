/**
 * The loopback side of an MCP OAuth sign-in: the listener the provider
 * redirects the browser to, and the reading of a callback address the owner
 * pastes into chat instead. Shares no state with `McpOAuthManager`.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { log } from "../logger.js";
import { failureFromProviderCode, McpOAuthError, type McpOAuthFailure } from "./oauth-errors.js";

export const AUTH_TIMEOUT_MS = 10 * 60 * 1000;

/** An address without its query: what a callback shares with the redirect URI it answers. */
export function addressOf(url: URL): string {
  return url.origin + url.pathname;
}

export function parsePastedCallback(text: string): { code: string; state?: string; iss?: string } | { error: string; state?: string; iss?: string; address: string } | null {
  const trimmed = text.trim();
  let params: URLSearchParams;
  let urlForm = false;
  let address: string | undefined;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      urlForm = true;
      const url = new URL(trimmed);
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") address = addressOf(url);
      params = url.searchParams;
    } else if (/^\??code=/i.test(trimmed)) {
      params = new URLSearchParams(trimmed.replace(/^\?/, ""));
    } else {
      return null;
    }
  } catch {
    return null;
  }
  const code = params.get("code");
  const state = params.get("state") ?? undefined;
  const iss = params.get("iss") ?? undefined;
  if (!code) {
    // A refused sign-in comes back with the provider's error text in the
    // address. Only to our own loopback redirect: elsewhere it is a link.
    const error = params.get("error");
    return address && error ? { error, state, iss, address } : null;
  }
  // A random link with ?code= is ordinary chat content. Only a full redirect
  // carrying its state is callback-shaped; the state-less form is limited to
  // a bare `code=`.
  if (urlForm && !state) return null;
  return { code, state, iss };
}

/** Not `req.headers.host`: a malformed one makes `new URL` throw in the listener, which exits the daemon. */
const CALLBACK_URL_BASE = "http://127.0.0.1";

/** Origin-form only: `//` would move the authority, and absolute-form is a proxy shape. */
function parseCallbackTarget(target: string | undefined): URL | null {
  if (!target || !target.startsWith("/") || target.startsWith("//")) return null;
  try {
    return new URL(target, CALLBACK_URL_BASE);
  } catch {
    return null;
  }
}

/** `required`: the provider says it always names itself (`authorization_response_iss_parameter_supported`). */
interface ExpectedIssuer { issuer: string; required: boolean }

/** RFC 9207 §2.4: an exact string comparison, nothing normalized. */
function issuerFailure(expected: ExpectedIssuer | undefined, iss: string | undefined): McpOAuthFailure | undefined {
  if (!expected) return undefined;
  if (iss === undefined) return expected.required ? "callback_issuer_missing" : undefined;
  return iss === expected.issuer ? undefined : "callback_issuer_mismatch";
}

/** Started by `McpOAuthManager` for each browser sign-in. */
export async function startCallbackServer(expectedState: string, configuredRedirectUri?: string) {
  const configured = configuredRedirectUri ? URL.parse(configuredRedirectUri) : undefined;
  if (configured === null || configured && configured.hostname !== "127.0.0.1" && configured.hostname !== "localhost") {
    // Only loopback: Tomo captures the callback itself.
    throw new McpOAuthError("callback_listener");
  }

  const expectedPath = configured?.pathname || "/oauth/callback";
  let resolveCallback: ((value: { code: string; state: string | null }) => void) | null = null;
  let rejectCallback: ((err: Error) => void) | null = null;
  let callbackSettled = false;
  let issuer: ExpectedIssuer | undefined;

  const callbackPromise = new Promise<{ code: string; state: string | null }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // It can be rejected before waitForCallback looks at it (the link is still
  // being sent), and never be looked at (the link could not be sent): that
  // must not become an unhandled rejection.
  callbackPromise.catch(() => {});

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Nothing may throw out of here (see CALLBACK_URL_BASE).
    try {
      handleCallbackRequest(req, res);
    } catch (err) {
      log.warn({ err }, "MCP OAuth callback request failed");
      try {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      } catch {
        // The socket is already gone; there is nowhere left to report.
      }
    }
  });

  const handleCallbackRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const url = parseCallbackTarget(req.url);
    if (!url) {
      res.writeHead(400);
      res.end("Bad request");
      return;
    }
    if (url.pathname !== expectedPath) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    // Anything on this machine can reach the port: a code settles the wait
    // only with this sign-in's state, and nothing with another state does.
    // An error with no state at all still fails it at once: some providers
    // leave the state off an error redirect, and the sign-in would otherwise
    // wait out its whole timeout behind a page that says nothing.
    const state = url.searchParams.get("state");
    const error = url.searchParams.get("error");
    if (state === null ? !error : state !== expectedState) {
      res.writeHead(400);
      res.end("This is not the sign-in Tomo is waiting for. You can close this tab.");
      return;
    }
    const iss = url.searchParams.get("iss") ?? undefined;
    if (issuerFailure(issuer, iss)) {
      res.writeHead(400);
      res.end("This answer does not name the provider Tomo asked. You can close this tab.");
      fail(error ?? "", iss);
      return;
    }
    if (error) {
      res.writeHead(400);
      res.end("OAuth failed. You can close this tab.");
      fail(error, iss);
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      res.writeHead(400);
      res.end("Missing OAuth code. You can close this tab.");
      if (!callbackSettled) {
        callbackSettled = true;
        rejectCallback?.(new McpOAuthError("bad_callback"));
      }
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Tomo received the OAuth login. You can close this tab.");
    complete(code, url.searchParams.get("state"), iss);
  };

  // Both ways back (this listener and a pasted address) pass the issuer check
  // here. On a failed one the provider's error is not looked at either.
  const fail = (error: string, iss: string | undefined): boolean => {
    if (callbackSettled) return false;
    callbackSettled = true;
    rejectCallback?.(new McpOAuthError(issuerFailure(issuer, iss) ?? failureFromProviderCode(error)));
    return true;
  };

  const complete = (code: string, state: string | null, iss: string | undefined): boolean => {
    if (callbackSettled) return false;
    if (issuerFailure(issuer, iss)) return fail("", iss);
    callbackSettled = true;
    resolveCallback?.({ code, state });
    return true;
  };

  const host = configured?.hostname ?? "127.0.0.1";
  const port = configured?.port ? Number(configured.port) : 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  // Authorization may outlive the session that started it, but must not keep
  // a stopping daemon alive.
  server.unref();

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const redirectUri = configured?.toString() ?? `http://127.0.0.1:${actualPort}${expectedPath}`;

  return {
    redirectUri,
    waitForCallback: async (expectedState: string) => {
      const result = await withTimeout(callbackPromise, AUTH_TIMEOUT_MS);
      if (result.state !== expectedState) throw new McpOAuthError("bad_callback");
      return result;
    },
    /** Call before the link goes out: whose answer the sign-in takes. */
    expectIssuer: (expected: ExpectedIssuer) => { issuer = expected; },
    complete,
    fail,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new McpOAuthError("timed_out")), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
