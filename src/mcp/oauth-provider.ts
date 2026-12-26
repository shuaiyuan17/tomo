/**
 * The provider side of an MCP OAuth flow: discovery, client registration and
 * the token endpoint. Holds no tokens; `McpOAuthManager` stores what comes back.
 */
import type { ExternalMcpServerConfig, McpOAuthConfig } from "./external-config.js";
import { isRecord } from "../is-record.js";
import { failureFromProviderCode, McpOAuthError, systemErrorCode, type McpOAuthFailure } from "./oauth-errors.js";
import type { OAuthTokenRecord } from "./oauth.js";

/** The SDK's own type, named through external-config so this module stays off the SDK. */
type McpServerConfig = ExternalMcpServerConfig["server"];

/** One request to a provider, body included: a stalled one would hold the refresh or the login behind it for good. */
const REQUEST_TIMEOUT_MS = 30_000;
const MCP_INITIALIZE_PROBE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "tomo", version: "1.0" },
  },
};

/** Too many requests or a server error: nothing the owner can fix in the settings. */
function isOutage(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * `invalid_client` (or a bare 401: a false positive costs one registration, a
 * false negative a login link that never works) makes the next login register
 * a new client.
 */
function tokenEndpointFailure(status: number, code: string | undefined): McpOAuthFailure {
  if (code === undefined && status === 401) return "invalid_client";
  const kind = code === undefined ? "other" : failureFromProviderCode(code);
  return kind === "other" && isOutage(status) ? "unavailable" : kind;
}

interface AuthorizationServerMetadata {
  /** Checked: the identifier the metadata was asked for. */
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
}

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

export class OAuthProviderClient {
  constructor(private readonly fetchImpl: typeof fetch) {}

  async discover(server: McpServerConfig, oauth: McpOAuthConfig, existing?: OAuthTokenRecord) {
    const resource = await this.discoverProtectedResource(server, oauth, existing);
    // What the server says now, not what it said at the last login: it may have
    // changed provider. The stored one only picks among several.
    const offered = resource.authorization_servers ?? [];
    const authorizationServer = oauth.authorizationServer
      ?? offered.find((issuer) => issuer === existing?.authorizationServer)
      ?? offered[0];
    if (!authorizationServer) throw new McpOAuthError("discovery_failed");

    const auth = await this.fetchAuthorizationServerMetadata(authorizationServer);
    return { resource, auth };
  }

  private async discoverProtectedResource(
    server: McpServerConfig,
    oauth: McpOAuthConfig,
    existing?: OAuthTokenRecord,
  ): Promise<ProtectedResourceMetadata> {
    if (!supportsHeaders(server)) return {};
    if (oauth.authorizationServer) return existing?.resource ? { resource: existing.resource } : {};

    const res = await this.request(server.url, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(MCP_INITIALIZE_PROBE),
    });
    const header = res.headers.get("www-authenticate") ?? "";
    const metadataUrl = parseResourceMetadataUrl(header) ?? protectedResourceMetadataUrl(server.url);

    const metadataRes = await this.request(metadataUrl, { method: "GET", headers: { Accept: "application/json" } });
    if (!metadataRes.ok) throw new McpOAuthError(isOutage(metadataRes.status) ? "unavailable" : "discovery_failed", { status: metadataRes.status });
    return await readJsonObject(metadataRes) as ProtectedResourceMetadata;
  }

  /** Only metadata an MCP client may use (RFC 8414 §3.3, and PKCE S256 stated): any other is as good as none, and the first reason is reported. */
  private async fetchAuthorizationServerMetadata(issuer: string): Promise<AuthorizationServerMetadata> {
    const urls = authorizationServerMetadataUrls(issuer);
    let outage: number | undefined;
    let refused: McpOAuthFailure | undefined;
    for (const url of urls) {
      let metadata: Partial<AuthorizationServerMetadata>;
      try {
        const res = await this.request(url, { method: "GET", headers: { Accept: "application/json" } });
        if (!res.ok) {
          if (isOutage(res.status)) outage = res.status;
          continue;
        }
        metadata = await readJsonObject(res) as Partial<AuthorizationServerMetadata>;
      } catch (err) {
        // The refusal already found says more than trouble at the second address.
        if (refused) break;
        throw err;
      }
      if (!metadata.authorization_endpoint || !metadata.token_endpoint) continue;
      if (metadata.issuer !== issuer) refused ??= "issuer_mismatch";
      else if (!supportsS256(metadata)) refused ??= "pkce_unsupported";
      else return metadata as AuthorizationServerMetadata;
    }
    if (refused) throw new McpOAuthError(refused);
    throw new McpOAuthError(outage === undefined ? "discovery_failed" : "unavailable", { status: outage });
  }

  async resolveClient(
    discovery: { auth: AuthorizationServerMetadata },
    oauth: McpOAuthConfig,
    redirectUri: string,
    stored?: OAuthTokenRecord,
  ): Promise<{ clientId: string; clientSecret?: string }> {
    // A client id means something only to the provider that gave it out.
    const existing = stored?.authorizationServer === discovery.auth.issuer ? stored : undefined;
    const formers = !existing && stored?.authorizationServer ? [stored.clientId, stored.replacedClientId] : [];
    if (oauth.clientId && !oauth.authorizationServer && formers.includes(oauth.clientId)) {
      throw new McpOAuthError("provider_changed");
    }
    // A client the issuer has rejected is reused only when there is nothing to
    // replace it with: no DIFFERENT configured id, no registration endpoint.
    const rejected = existing?.clientRejectedAt ? existing.clientId : undefined;
    if (existing?.clientId && !rejected) return { clientId: existing.clientId, clientSecret: existing.clientSecret };
    if (oauth.clientId && oauth.clientId !== rejected) return { clientId: oauth.clientId };
    if (!discovery.auth.registration_endpoint) {
      if (existing?.clientId) return { clientId: existing.clientId, clientSecret: existing.clientSecret };
      if (oauth.clientId) return { clientId: oauth.clientId };
      throw new McpOAuthError("client_registration");
    }

    const response = await this.request(discovery.auth.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: oauth.clientName ?? "Tomo",
        // The redirect is always to this machine (startCallbackServer).
        application_type: "native",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: oauth.scopes.join(" "),
      }),
    });
    if (!response.ok) throw new McpOAuthError(isOutage(response.status) ? "unavailable" : "client_registration", { status: response.status });
    const body = await readJsonObject(response) as { client_id?: string; client_secret?: string };
    if (!body.client_id) throw new McpOAuthError("client_registration");
    return { clientId: body.client_id, clientSecret: body.client_secret };
  }

  async exchangeToken(tokenEndpoint: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const body = new URLSearchParams(params);
    const response = await this.request(tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
    });
    if (!response.ok) {
      let code: string | undefined;
      try {
        const body = await response.json() as { error?: unknown };
        if (typeof body.error === "string") code = body.error;
      } catch {
        // Not JSON: the status alone has to do.
      }
      throw new McpOAuthError(tokenEndpointFailure(response.status, code), { status: response.status });
    }
    return await readJsonObject(response);
  }

  /** Every request of this flow. A fetch error can quote the address or the headers it was given. */
  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      const code = systemErrorCode(err);
      // An address of the provider's that is none is not an outage.
      throw new McpOAuthError(code === "ERR_INVALID_URL" ? "discovery_failed" : "unavailable", { code });
    }
  }
}

export function supportsHeaders(server: McpServerConfig): server is Extract<McpServerConfig, { type: "http" | "sse" }> {
  return server.type === "http" || server.type === "sse";
}

function supportsS256(metadata: Partial<AuthorizationServerMetadata>): boolean {
  const methods: unknown = metadata.code_challenge_methods_supported;
  return Array.isArray(methods) && methods.includes("S256");
}

function parseResourceMetadataUrl(header: string): string | null {
  const match = /resource_metadata=(?:"([^"]+)"|([^,\s]+))/i.exec(header);
  return match?.[1] ?? match?.[2] ?? null;
}

function authorizationServerMetadataUrls(issuer: string): string[] {
  const url = providerUrl(issuer);
  const suffix = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return [
    `${url.origin}/.well-known/oauth-authorization-server${suffix}`,
    `${url.origin}/.well-known/openid-configuration${suffix}`,
  ];
}

function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  const suffix = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/oauth-protected-resource${suffix}`;
}

/** An address from the provider's metadata; `new URL` quotes it when it is not one. */
export function providerUrl(text: string): URL {
  try {
    return new URL(text);
  } catch {
    throw new McpOAuthError("discovery_failed");
  }
}

/** A JSON object body. `Response.json()` quotes the start of a body it cannot parse. */
async function readJsonObject(response: Response): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new McpOAuthError("bad_response", { status: response.status });
  }
  if (!isRecord(body)) throw new McpOAuthError("bad_response", { status: response.status });
  return body;
}
