import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { isRecord } from "../is-record.js";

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
}

export const SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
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
  const result: ExternalMcpInspection = { servers: {}, problems: [], missingEnv: {} };
  if (raw === undefined || raw === null) return result;
  if (!isRecord(raw)) {
    result.problems.push(`mcpServers: expected an object of named servers (got ${describeKind(raw)}; ignoring)`);
    return result;
  }

  for (const [name, value] of Object.entries(raw)) {
    const label = `mcpServers[${JSON.stringify(name)}]`;
    if (!SERVER_NAME_RE.test(name)) {
      result.problems.push(`${label}: a server name may use only letters, digits, ".", "_" and "-" (dropping the entry)`);
      continue;
    }
    if (!isRecord(value)) {
      result.problems.push(`${label}: expected an object (got ${describeKind(value)}; dropping the entry)`);
      continue;
    }
    // The switches first: `enabled: "false"` must not load a server meant to be off.
    const toggle = toggleProblem(value);
    if (toggle) {
      result.problems.push(`${label}: ${toggle} (dropping the entry)`);
      continue;
    }
    if (value.enabled === false || value.disabled === true) continue;
    const shape = shapeProblem(value);
    if (shape) {
      result.problems.push(`${label}: ${shape} (dropping the entry)`);
      continue;
    }

    const missing = new Set<string>();
    const parsed = parseServer(value, env, missing);
    if ("problem" in parsed) {
      result.problems.push(`${label}: ${parsed.problem} (dropping the entry)`);
      continue;
    }
    const oauth = parseOAuthConfig(value.oauth, name, env, missing);
    result.servers[name] = stripUndefined({ server: parsed.server, oauth }) as ExternalMcpServerConfig;
    if (missing.size > 0) result.missingEnv[name] = [...missing].sort();
  }
  return result;
}

/** A field of a known name with the wrong kind of value: rather an error than a silent drop or coercion. */
function toggleProblem(value: RawMcpServer): string | null {
  for (const key of ["enabled", "disabled"]) {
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
