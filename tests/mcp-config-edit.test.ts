import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editMcpServers } from "../src/mcp/config-edit.js";
import { mcpEntryFingerprints } from "../src/mcp/external-config.js";

/** The web page's edits of mcpServers: written whole, backed up first, refused rather than guessed. */
let dir: string;
let file: string;
let backup: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-mcp-edit-")); file = join(dir, "config.json"); backup = join(dir, "config.json.bak"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = (path = file) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const digest = (servers: Record<string, unknown>, name: string) => mcpEntryFingerprints(servers)[name]!;

describe("editMcpServers", () => {
  it("adds entries, keeps everything else in the file, and backs up the old file first", () => {
    writeFileSync(file, JSON.stringify({ model: "x", mcpServers: { docs: { url: "https://docs.example/mcp" } } }));
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "notes-mcp", args: ["--x"] } } })).toEqual({ ok: true, names: ["notes"] });
    expect(read()).toEqual({ model: "x", mcpServers: { docs: { url: "https://docs.example/mcp" }, notes: { command: "notes-mcp", args: ["--x"] } } });
    expect(read(backup)).toEqual({ model: "x", mcpServers: { docs: { url: "https://docs.example/mcp" } } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("starts a missing file, but never overwrites one it cannot read", () => {
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "notes-mcp" } } })).toMatchObject({ ok: true });
    expect(read()).toEqual({ mcpServers: { notes: { command: "notes-mcp" } } });
    writeFileSync(file, "{ not json");
    expect(editMcpServers(file, backup, { op: "add", servers: { more: { command: "m" } } })).toEqual({ ok: false, error: "config_unreadable" });
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("refuses an mcpServers that is not an object, and turning on or off an entry that is not one", () => {
    writeFileSync(file, JSON.stringify({ mcpServers: ["docs"] }));
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "notes-mcp" } } })).toEqual({ ok: false, error: "config_unreadable" });
    const servers = { docs: "https://docs.example/mcp" };
    writeFileSync(file, JSON.stringify({ mcpServers: servers }));
    expect(editMcpServers(file, backup, { op: "set-enabled", name: "docs", enabled: false, from: digest(servers, "docs") }))
      .toEqual({ ok: false, error: "mcp_invalid", name: "docs", problem: "the entry is not an object" });
    expect(read()).toEqual({ mcpServers: servers });
    expect(existsSync(backup)).toBe(false);
  });

  it("refuses over a config symlink whose target is gone, and writes through a working one", () => {
    symlinkSync(join(dir, "unmounted", "config.json"), file);
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "notes-mcp" } } })).toEqual({ ok: false, error: "config_unreadable" });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);

    rmSync(file);
    const real = join(dir, "real-config.json");
    writeFileSync(real, JSON.stringify({ model: "x" }));
    symlinkSync(real, file);
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "notes-mcp" } } })).toMatchObject({ ok: true });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(read(real)).toEqual({ model: "x", mcpServers: { notes: { command: "notes-mcp" } } });
  });

  it("refuses a name already there, and an entry that would not load, with the reason", () => {
    writeFileSync(file, JSON.stringify({ mcpServers: { docs: { url: "https://docs.example/mcp" } } }));
    expect(editMcpServers(file, backup, { op: "add", servers: { docs: { command: "x" } } })).toEqual({ ok: false, error: "mcp_exists", name: "docs" });
    expect(editMcpServers(file, backup, { op: "add", servers: { typo: { cmd: "x" } } })).toMatchObject({ ok: false, error: "mcp_invalid", name: "typo", problem: expect.stringContaining('"command"') });
    expect(editMcpServers(file, backup, { op: "add", servers: { "bad name": { command: "x" } } })).toMatchObject({ ok: false, error: "mcp_invalid", name: "bad name" });
    expect(read()).toEqual({ mcpServers: { docs: { url: "https://docs.example/mcp" } } });
    expect(existsSync(backup)).toBe(false);
  });

  it("turns an entry off with enabled: false and on again by dropping it, only from the version the page saw", () => {
    const docs = { url: "https://docs.example/mcp", disabled: false };
    writeFileSync(file, JSON.stringify({ mcpServers: { docs } }));
    expect(editMcpServers(file, backup, { op: "set-enabled", name: "docs", enabled: false, from: "0".repeat(32) })).toEqual({ ok: false, error: "mcp_changed", name: "docs" });
    expect(editMcpServers(file, backup, { op: "set-enabled", name: "docs", enabled: false, from: digest({ docs }, "docs") })).toEqual({ ok: true, names: ["docs"] });
    const off = { url: "https://docs.example/mcp", enabled: false };
    expect(read()).toEqual({ mcpServers: { docs: off } });
    expect(editMcpServers(file, backup, { op: "set-enabled", name: "docs", enabled: true, from: digest({ docs: off }, "docs") })).toMatchObject({ ok: true });
    expect(read()).toEqual({ mcpServers: { docs: { url: "https://docs.example/mcp" } } });
  });

  it("never writes an entry that would stop Tomo from starting once enabled, even one added disabled", () => {
    const broken = { type: "http", enabled: false };
    writeFileSync(file, JSON.stringify({ mcpServers: { broken } }));
    expect(editMcpServers(file, backup, { op: "set-enabled", name: "broken", enabled: true, from: digest({ broken }, "broken") }))
      .toMatchObject({ ok: false, error: "mcp_invalid", name: "broken", problem: expect.stringContaining("url") });
    expect(editMcpServers(file, backup, { op: "add", servers: { other: { type: "http", enabled: false } } })).toMatchObject({ ok: false, error: "mcp_invalid", name: "other" });
    expect(editMcpServers(file, backup, { op: "add", servers: { quoted: { command: "node", enabled: "false" } } })).toMatchObject({ ok: false, error: "mcp_invalid", name: "quoted" });
    expect(read()).toEqual({ mcpServers: { broken } });
  });

  it("removes an entry, and says when it is gone already", () => {
    const docs = { url: "https://docs.example/mcp" };
    writeFileSync(file, JSON.stringify({ mcpServers: { docs, notes: { command: "n" } } }));
    expect(editMcpServers(file, backup, { op: "remove", name: "docs", from: digest({ docs }, "docs") })).toEqual({ ok: true, names: ["docs"] });
    expect(read()).toEqual({ mcpServers: { notes: { command: "n" } } });
    expect(editMcpServers(file, backup, { op: "remove", name: "docs", from: digest({ docs }, "docs") })).toEqual({ ok: false, error: "mcp_not_found", name: "docs" });
    expect(editMcpServers(file, backup, { op: "remove", name: "constructor", from: "0".repeat(32) })).toEqual({ ok: false, error: "mcp_not_found", name: "constructor" });
  });

  it("edits the older mcp.servers block where that is the one in use", () => {
    writeFileSync(file, JSON.stringify({ mcp: { servers: { docs: { url: "https://docs.example/mcp" } }, other: 1 } }));
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "n" } } })).toMatchObject({ ok: true });
    expect(read()).toEqual({ mcp: { servers: { docs: { url: "https://docs.example/mcp" }, notes: { command: "n" } }, other: 1 } });
  });

  it("reads mcpServers: null as unset, as the loader does", () => {
    writeFileSync(file, JSON.stringify({ mcpServers: null, mcp: { servers: { docs: { url: "https://docs.example/mcp" } } } }));
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "n" } } })).toMatchObject({ ok: true });
    expect(read()).toEqual({ mcpServers: null, mcp: { servers: { docs: { url: "https://docs.example/mcp" }, notes: { command: "n" } } } });
    writeFileSync(file, JSON.stringify({ mcpServers: null }));
    expect(editMcpServers(file, backup, { op: "add", servers: { notes: { command: "n" } } })).toMatchObject({ ok: true });
    expect(read()).toEqual({ mcpServers: { notes: { command: "n" } } });
  });

  it("refuses names the page could not edit, and a server past the 128 it lists", () => {
    writeFileSync(file, JSON.stringify(JSON.parse('{"mcpServers": {"__proto__": {"enabled": false, "type": "http"}}}')));
    expect(editMcpServers(file, backup, { op: "set-enabled", name: "__proto__", enabled: true, from: mcpEntryFingerprints(JSON.parse('{"__proto__": {"enabled": false, "type": "http"}}'))["__proto__"]! }))
      .toMatchObject({ ok: false, error: "mcp_invalid", name: "__proto__" });
    for (const name of [".", ".."]) expect(editMcpServers(file, backup, { op: "add", servers: { [name]: { command: "x" } } })).toMatchObject({ ok: false, error: "mcp_invalid", name });
    writeFileSync(file, JSON.stringify({ mcpServers: Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`s${i}`, { command: "c" }])) }));
    expect(editMcpServers(file, backup, { op: "add", servers: { more: { command: "m" } } })).toMatchObject({ ok: false, error: "mcp_invalid", problem: "more than 128 servers" });
  });

  it("refuses an edit that would make config.json too large for the page to read", () => {
    writeFileSync(file, JSON.stringify({ notes: "x".repeat(1024 * 1024 - 200), mcpServers: {} }));
    expect(editMcpServers(file, backup, { op: "add", servers: { more: { command: "m", args: ["y".repeat(400)] } } })).toEqual({ ok: false, error: "config_too_large" });
    expect(existsSync(backup)).toBe(false);
  });

  it("takes names like constructor as ordinary entries, and refuses __proto__", () => {
    writeFileSync(file, JSON.stringify({ mcpServers: {} }));
    expect(editMcpServers(file, backup, { op: "add", servers: { constructor: { command: "c" } } })).toMatchObject({ ok: true });
    expect(read()).toEqual({ mcpServers: { constructor: { command: "c" } } });
    expect(editMcpServers(file, backup, { op: "add", servers: JSON.parse('{"__proto__": {"command": "p"}}') as Record<string, Record<string, unknown>> }))
      .toEqual({ ok: false, error: "mcp_invalid", name: "__proto__", problem: "invalid name" });
  });
});
