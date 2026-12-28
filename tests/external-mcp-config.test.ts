import { describe, expect, it } from "vitest";
import { expandEnvVars, inspectExternalMcpServers, UNNAMED_BARE_VARIABLE } from "../src/mcp/external-config.js";

describe("external MCP config", () => {
  it("parses stdio, http, and sse servers", () => {
    const servers = inspectExternalMcpServers({
      filesystem: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "$ROOT"],
        env: { TOKEN: "${TOKEN}" },
      },
      docs: {
        type: "streamable-http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer ${TOKEN}" },
      },
      events: {
        type: "sse",
        url: "https://example.com/sse",
        alwaysLoad: true,
        timeout: 5000,
      },
    }, { ROOT: "/tmp/root", TOKEN: "secret" }).servers;

    expect(servers.filesystem.server).toEqual({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/root"],
      env: { TOKEN: "secret" },
    });
    expect(servers.docs.server).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer secret" },
    });
    expect(servers.events.server).toEqual({
      type: "sse",
      url: "https://example.com/sse",
      alwaysLoad: true,
      timeout: 5000,
    });
  });

  it("skips disabled or malformed servers", () => {
    const servers = inspectExternalMcpServers({
      disabled: { type: "http", url: "https://example.com/mcp", enabled: false },
      badName: { type: "http" },
      "bad name": { command: "node", args: ["server.js"] },
      valid: { type: "stdio", command: "node", args: ["server.js"] },
    }).servers;

    expect(Object.keys(servers)).toEqual(["valid"]);
    expect(servers.valid.server).toEqual({ type: "stdio", command: "node", args: ["server.js"] });
  });

  it("expands braced and bare environment variables", () => {
    expect(expandEnvVars("Bearer ${TOKEN} from $HOST", { TOKEN: "abc", HOST: "local" })).toBe("Bearer abc from local");
  });

  it("parses harness-only OAuth config without putting it in the SDK server object", () => {
    const servers = inspectExternalMcpServers({
      github: {
        type: "http",
        url: "https://api.githubcopilot.com/mcp/",
        oauth: {
          authorizationServer: "https://${AUTH_HOST}",
          clientId: "client-123",
          scopes: "repo read:user",
          tokenStoreKey: "github-copilot",
          redirectUri: "http://127.0.0.1:3917/callback",
        },
      },
    }, { AUTH_HOST: "github.com/login/oauth" }).servers;

    expect(servers.github.server).toEqual({
      type: "http",
      url: "https://api.githubcopilot.com/mcp/",
    });
    expect(servers.github.oauth).toEqual({
      authorizationServer: "https://github.com/login/oauth",
      clientId: "client-123",
      scopes: ["repo", "read:user"],
      tokenStoreKey: "github-copilot",
      redirectUri: "http://127.0.0.1:3917/callback",
      clientName: "Tomo",
    });
  });
});

describe("external MCP config problems", () => {
  it("says why each dropped entry was dropped, and leaves disabled ones alone", () => {
    const { servers, problems } = inspectExternalMcpServers({
      "bad name!": { command: "node" },
      typo: { cmd: "node" },
      noUrl: { type: "http" },
      weird: { type: "websocket", url: "wss://example.com" },
      notObject: "npx server",
      off: { command: "node", enabled: false },
      fine: { command: "node" },
    }, {});

    expect(Object.keys(servers)).toEqual(["fine"]);
    expect(problems).toEqual([
      'mcpServers["bad name!"]: a server name may use only letters, digits, ".", "_" and "-" (dropping the entry)',
      'mcpServers["typo"]: needs a "command" (a program to run) or a "url" (a remote server) (dropping the entry)',
      'mcpServers["noUrl"]: a "http" server needs a "url" (dropping the entry)',
      'mcpServers["weird"]: unknown "type" (a string): use "stdio", "http" or "sse" (dropping the entry)',
      'mcpServers["notObject"]: expected an object (got a string; dropping the entry)',
    ]);
  });

  it("reads an entry with a url and no type as a remote http server", () => {
    const { servers, problems } = inspectExternalMcpServers({ docs: { url: "https://example.com/mcp" } }, {});
    expect(problems).toEqual([]);
    expect(servers.docs.server).toEqual({ type: "http", url: "https://example.com/mcp" });
  });

  it("names the unset variables each kept server refers to, without echoing values", () => {
    const { servers, missingEnv } = inspectExternalMcpServers({
      remote: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${NOT_SET}" } },
      local: { command: "node", args: ["$ROOT", "$ALSO_MISSING"], env: { KEY: "${SET}" } },
      clean: { command: "node", env: { KEY: "${SET}" } },
    }, { ROOT: "/r", SET: "secret-value" });

    expect(servers.remote.server).toMatchObject({ headers: { Authorization: "Bearer " } });
    expect(missingEnv).toEqual({ remote: ["NOT_SET"], local: [UNNAMED_BARE_VARIABLE] });
  });

  it("does not name a bare $ reference, which may be part of a literal secret", () => {
    const { missingEnv } = inspectExternalMcpServers({
      remote: { url: "https://example.com/mcp", headers: { Authorization: "Basic pa$SecretPart123" } },
    }, {});
    expect(JSON.stringify(missingEnv)).not.toContain("SecretPart");
    expect(missingEnv.remote).toEqual([UNNAMED_BARE_VARIABLE]);
  });

  it("never echoes the value of a mistyped field", () => {
    const { problems } = inspectExternalMcpServers({ x: { type: "sk-live-0123456789abcdef", url: "https://example.com" } }, {});
    expect(problems.join("\n")).not.toContain("sk-live");
  });

  it("refuses fields of the wrong kind instead of dropping or coercing them", () => {
    const { servers, problems } = inspectExternalMcpServers({
      offByString: { command: "node", enabled: "false" },
      argsString: { command: "node", args: "--flag" },
      headersList: { url: "https://example.com", headers: ["Authorization: x"] },
      parked: { cmd: "node", enabled: false },
    }, {});
    expect(servers).toEqual({});
    expect(problems).toEqual([
      'mcpServers["offByString"]: "enabled" must be true or false (got a string) (dropping the entry)',
      'mcpServers["argsString"]: "args" must be a list (got a string) (dropping the entry)',
      'mcpServers["headersList"]: "headers" must be an object (got a list) (dropping the entry)',
    ]);
  });

  it("reports a non-object mcpServers block", () => {
    expect(inspectExternalMcpServers(["x"], {}).problems).toEqual([
      "mcpServers: expected an object of named servers (got a list; ignoring)",
    ]);
  });
});
