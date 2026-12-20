import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { createHash } from "node:crypto";
import { isRecord } from "../is-record.js";
import { SERVER_NAME_RE } from "./names.js";

type Env = Record<string, string | undefined>;

type RawMcpServer = Record<string, unknown>;

export interface McpOAuthConfig {
  authorizationServer?: string;
  clientId?: string;
  scopes: string[];
  tokenStoreKey: string;
  redirectUri?: string;
  clientName?: string;
}

export interface ExternalMcpServerConfig {
  server: McpServerConfig;
  oauth?: McpOAuthConfig;
  /**
   * `passSender: true`: Tomo connects to the server itself (not the CLI) and
   * puts the turn's sender in each `tools/call`'s `_meta` as `tomo/sender`,
   * when one person sent the turn (agent/sender-proxy.ts). Off by default.
   */
  passSender?: true;
}

const ENV_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * What `missing` collects for an unset bare `$NAME`. Its name is not reported:
 * a bare `$` may sit inside a literal credential (`pa$sWord`), and naming
 * the "variable" would print part of it. `${NAME}` is unambiguous and named.
 */
export const UNNAMED_BARE_VARIABLE = "$… (a bare $ reference; write it as ${NAME} to see its name here)";

export function expandEnvVars(value: string, env: Env = process.env, missing?: Set<string>): string {
  return value.replace(ENV_VAR_RE, (_match, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare ?? "";
    const found = env[name];
    if (found === undefined) missing?.add(braced !== undefined ? braced : UNNAMED_BARE_VARIABLE);
    return found ?? "";
  });
}

/** What `inspectExternalMcpServers` found besides the servers it kept. */
export interface ExternalMcpInspection {
  servers: Record<string, ExternalMcpServerConfig>;
  /**
   * Entries dropped because they cannot work as written, one line each that
   * names the entry and what to change. Config builds these into
   * `configIssues`, like a bad `plugins` entry.
   */
  problems: string[];
  /** The same problems by entry name, without the `mcpServers[...]` label (for the web page's cards). */
  problemByServer: Record<string, string>;
  /**
   * Per kept server, the `${VAR}` / `$VAR` names that are not set in this
   * process's environment and so expanded to "". Not a startup blocker:
   * under launchd the shell's variables are routinely absent, and refusing to
   * start would take the whole of Tomo down over one server.
   */
  missingEnv: Record<string, string[]>;
}

/** Parse `mcpServers`, dropping what cannot work. See `inspectExternalMcpServers` for the reasons. */
export function parseExternalMcpServers(
  raw: unknown,
  env: Env = process.env,
): Record<string, ExternalMcpServerConfig> {
  return inspectExternalMcpServers(raw, env).servers;
}

/**
 * Parse `mcpServers` and say why each dropped entry was dropped. A disabled
 * entry (`enabled: false` / `disabled: true`) is left out without a problem.
 * An entry with a `url` and no `type` is a remote (http) server, as Claude
 * Desktop, Cursor and Claude Code read it.
 */
export function inspectExternalMcpServers(raw: unknown, env: Env = process.env): ExternalMcpInspection {
  const result: ExternalMcpInspection = { servers: {}, problems: [], problemByServer: {}, missingEnv: {} };
  const drop = (name: string, detail: string) => {
    result.problems.push(`mcpServers[${JSON.stringify(name)}]: ${detail} (dropping the entry)`);
    result.problemByServer[name] = detail;
  };
  if (raw === undefined || raw === null) return result;
  if (!isRecord(raw)) {
    result.problems.push(`mcpServers: expected an object of named servers (got ${describeKind(raw)}; ignoring)`);
    return result;
  }

  for (const [name, value] of Object.entries(raw)) {
    const label = `mcpServers[${JSON.stringify(name)}]`;
    if (!SERVER_NAME_RE.test(name)) {
      drop(name, `a server name may use only letters, digits, ".", "_" and "-"`);
      continue;
    }
    if (!isRecord(value)) {
      result.problems.push(`${label}: expected an object (got ${describeKind(value)}; dropping the entry)`);
      result.problemByServer[name] = `expected an object (got ${describeKind(value)})`;
      continue;
    }
    // The switches first: `enabled: "false"` must not load a server meant to be off.
    const toggle = toggleProblem(value);
    if (toggle) {
      drop(name, toggle);
      continue;
    }
    if (value.enabled === false || value.disabled === true) continue;
    const shape = shapeProblem(value);
    if (shape) {
      drop(name, shape);
      continue;
    }

    const missing = new Set<string>();
    const parsed = parseServer(value, env, missing);
    if ("problem" in parsed) {
      drop(name, parsed.problem);
      continue;
    }
    const oauth = parseOAuthConfig(value.oauth, name, env, missing);
    // Tomo then speaks to the server itself: what only the CLI does for a server would not happen, so it is refused rather than dropped in silence.
    if (value.passSender === true && (oauth || parsed.server.type === "sse" || (parsed.server as { tools?: unknown }).tools !== undefined)) {
      drop(name, `"passSender" works with a stdio or http server without "oauth" or "tools"; remove "passSender", or those`);
      continue;
    }
    result.servers[name] = stripUndefined({ server: parsed.server, oauth, passSender: value.passSender === true ? true as const : undefined }) as ExternalMcpServerConfig;
    if (missing.size > 0) result.missingEnv[name] = [...missing].sort();
  }
  return result;
}

/** A field of a known name with the wrong kind of value: rather an error than a silent drop or coercion. */
function toggleProblem(value: RawMcpServer): string | null {
  for (const key of ["enabled", "disabled", "passSender"]) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") return `"${key}" must be true or false (got ${describeKind(value[key])})`;
  }
  return null;
}

function shapeProblem(value: RawMcpServer): string | null {
  if (value.alwaysLoad !== undefined && typeof value.alwaysLoad !== "boolean") return `"alwaysLoad" must be true or false (got ${describeKind(value.alwaysLoad)})`;
  for (const key of ["type", "command", "url"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return `"${key}" must be a string (got ${describeKind(value[key])})`;
  }
  if (value.args !== undefined && !Array.isArray(value.args)) return `"args" must be a list (got ${describeKind(value.args)})`;
  for (const key of ["env", "headers", "oauth"]) {
    if (value[key] !== undefined && !isRecord(value[key])) return `"${key}" must be an object (got ${describeKind(value[key])})`;
  }
  if (value.tools !== undefined && !Array.isArray(value.tools)) return `"tools" must be a list (got ${describeKind(value.tools)})`;
  return null;
}

/** JSON with object keys sorted, so two equal entries print the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A digest of each `mcpServers` entry as written (valid or not, enabled or
 * not), keyed by name. The daemon keeps the digests of the config it started
 * with; the web page compares them with the file to say which entries change
 * only after a restart. A digest, so the values themselves need not travel.
 */
export function mcpEntryFingerprints(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  // fromEntries: own properties for every name, "__proto__" included.
  return Object.fromEntries(Object.entries(raw).map(([name, value]) => [name, createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 32)]));
}

/**
 * The values in the servers' `headers` and `env` (expanded), and the part of
 * each after an auth scheme (`Bearer x` → `x`): what an error from a server
 * must never show. For scrubbing text that leaves the daemon.
 */
export function mcpSecretLiterals(servers: Readonly<Record<string, ExternalMcpServerConfig>>): string[] {
  const out = new Set<string>();
  for (const { server } of Object.values(servers)) {
    const record = server as { headers?: Record<string, string>; env?: Record<string, string>; args?: string[]; url?: string };
    // An argument or a URL path segment can be a key too (`--api-key …`, `/mcp/<token>/sse`); long ones only, so a flag stays readable.
    for (const value of [...(record.args ?? []), ...urlSegments(record.url)]) {
      const trimmed = value.trim();
      if (trimmed.length >= 8) out.add(trimmed);
      // `--api-key=value`: the value alone too.
      const assigned = /^[^=]+=(.{8,})$/.exec(trimmed)?.[1];
      if (assigned) out.add(assigned);
    }
    for (const value of [...Object.values(record.headers ?? {}), ...Object.values(record.env ?? {})]) {
      const trimmed = value.trim();
      if (trimmed.length >= 4) out.add(trimmed);
      const credential = /^[A-Za-z][\w-]*\s+(\S{4,})$/.exec(trimmed)?.[1];
      if (credential) out.add(credential);
    }
  }
  // Longest first, so a value is replaced whole before a part of it.
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * A URL's path segments and query values, for `mcpSecretLiterals`. One that
 * does not parse (no scheme) is cut at every separator: its host goes too.
 */
function urlSegments(url: string | undefined): string[] {
  if (!url) return [];
  try {
    const parsed = new URL(url);
    return [...parsed.pathname.split("/"), ...parsed.searchParams.values(), parsed.username, parsed.password].filter(Boolean);
  } catch { return url.split(/[/?#&=:@\s]+/).filter(Boolean); }
}

/** A value's kind for a problem line. Never the value itself: it may be a secret. */
function describeKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

function parseServer(raw: RawMcpServer, env: Env, missing: Set<string>): { server: McpServerConfig } | { problem: string } {
  const hasUrl = typeof raw.url === "string" && raw.url.trim() !== "";
  const hasCommand = typeof raw.command === "string" && raw.command.trim() !== "";
  const type = raw.type === "streamable-http" ? "http"
    : raw.type === undefined && hasUrl && !hasCommand ? "http"
      : raw.type;

  if (type === "http" || type === "sse") {
    if (!hasUrl) return { problem: `a "${type}" server needs a "url"` };
    return { server: stripUndefined({
      type,
      url: expandEnvVars((raw.url as string).trim(), env, missing),
      headers: parseStringRecord(raw.headers, env, missing),
      tools: parseToolPolicies(raw.tools),
      timeout: parsePositiveNumber(raw.timeout),
      alwaysLoad: typeof raw.alwaysLoad === "boolean" ? raw.alwaysLoad : undefined,
    }) as McpServerConfig };
  }

  if (type === undefined || type === "stdio") {
    if (!hasCommand) {
      return { problem: type === "stdio"
        ? `a "stdio" server needs a "command"`
        : `needs a "command" (a program to run) or a "url" (a remote server)` };
    }
    return { server: stripUndefined({
      type: type === "stdio" ? "stdio" : undefined,
      command: expandEnvVars((raw.command as string).trim(), env, missing),
      args: Array.isArray(raw.args) ? raw.args.map((arg) => expandEnvVars(String(arg), env, missing)) : undefined,
      env: parseStringRecord(raw.env, env, missing),
      timeout: parsePositiveNumber(raw.timeout),
      alwaysLoad: typeof raw.alwaysLoad === "boolean" ? raw.alwaysLoad : undefined,
    }) as McpServerConfig };
  }

  // The value itself is never echoed: a pasted credential could sit there.
  return { problem: `unknown "type" (${describeKind(type)}): use "stdio", "http" or "sse"` };
}

function parseOAuthConfig(raw: unknown, serverName: string, env: Env, missing?: Set<string>): McpOAuthConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const scopes = Array.isArray(raw.scopes)
    ? raw.scopes.map(String).map((s) => s.trim()).filter(Boolean)
    : typeof raw.scopes === "string"
      ? raw.scopes.split(/\s+/).map((s) => s.trim()).filter(Boolean)
      : [];

  const tokenStoreKey = typeof raw.tokenStoreKey === "string" && raw.tokenStoreKey.trim()
    ? raw.tokenStoreKey.trim()
    : serverName;

  return stripUndefined({
    authorizationServer: typeof raw.authorizationServer === "string" && raw.authorizationServer.trim()
      ? expandEnvVars(raw.authorizationServer.trim(), env, missing)
      : undefined,
    clientId: typeof raw.clientId === "string" && raw.clientId.trim()
      ? expandEnvVars(raw.clientId.trim(), env, missing)
      : undefined,
    scopes,
    tokenStoreKey,
    redirectUri: typeof raw.redirectUri === "string" && raw.redirectUri.trim()
      ? expandEnvVars(raw.redirectUri.trim(), env, missing)
      : undefined,
    clientName: typeof raw.clientName === "string" && raw.clientName.trim()
      ? raw.clientName.trim()
      : "Tomo",
  }) as McpOAuthConfig;
}

function parseStringRecord(raw: unknown, env: Env, missing?: Set<string>): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      result[key] = expandEnvVars(String(value), env, missing);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseToolPolicies(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  const policies = raw.flatMap((item) => {
    if (!isRecord(item)) return [];
    if (typeof item.name !== "string") return [];
    const policy = item.permission_policy;
    if (policy !== "always_allow" && policy !== "always_ask" && policy !== "always_deny") return [];
    return [{ name: item.name, permission_policy: policy }];
  });
  return policies.length > 0 ? policies : undefined;
}

function parsePositiveNumber(raw: unknown): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}
