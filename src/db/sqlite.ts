import { createRequire } from "node:module";

/** Typed here: the pinned @types/node predate `timeout`, and Node 26 renames the class. */
export interface SqliteStatement {
  run(...params: SqliteValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: SqliteValue[]): Record<string, unknown> | undefined;
  all(...params: SqliteValue[]): Record<string, unknown>[];
}

export type SqliteValue = string | number | bigint | null | Uint8Array;

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
  readonly isOpen?: boolean;
}

export interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean; timeout?: number; open?: boolean }) => SqliteDatabase;
}

let cached: SqliteModule | null = null;

/** Only that one ExperimentalWarning, only during the load, so it stays out of the log and command output. */
export function loadNodeSqlite(): SqliteModule {
  if (cached) return cached;
  const require = createRequire(import.meta.url);
  const original = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...rest: unknown[]) {
    const first = rest[0];
    const type = typeof first === "string" ? first : (first as { type?: string } | undefined)?.type;
    const text = typeof warning === "string" ? warning : warning?.message;
    if ((type === "ExperimentalWarning" || (warning as Error)?.name === "ExperimentalWarning") && /sqlite/i.test(text ?? "")) return;
    return (original as (...args: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    cached = require("node:sqlite") as SqliteModule;
  } finally {
    process.emitWarning = original;
  }
  return cached;
}
