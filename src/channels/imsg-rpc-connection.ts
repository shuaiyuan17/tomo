import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { markDefiniteFailure } from "./types.js";
import { shortErrorMessage } from "../error-text.js";
import { log } from "../logger.js";

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
// Cap on in-flight RPC requests. Past this the pending map is treated as a
// symptom of a stuck child; new requests fail fast instead of piling up.
const MAX_PENDING_REQUESTS = 256;
/**
 * Requests in a row that timed out with not one line from the child between
 * them: the child is hung (alive, reading, never answering), and nothing it
 * holds would ever be answered. Killed so its owner starts a new one.
 */
const HUNG_AFTER_SILENT_TIMEOUTS = 3;

/**
 * The imsg child answered the RPC with an error. Definite by construction: the
 * request was processed and refused, so nothing was sent. That lets the
 * channel fall back to a plain send on a refusal, and the delivery pipeline
 * re-send a caption whose picture was refused. A timeout or a dead child is a
 * plain Error and stays ambiguous.
 *
 * Also used, with no `rpcCode`, for a request that was never written to any
 * child (see {@link notSentError}): equally certain that nothing went out.
 */
export class ImsgRpcResponseError extends Error {
  /**
   * The JSON-RPC error's `code` and `data`, kept structured so the log line
   * (pino serializes an Error's own fields) shows them as they arrived.
   * Named `rpc*` so describeError, which reads `code`/`data`, does not append
   * them a second time after the message that already spells them out.
   */
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  /** The message without the RPC `data`: what shortErrorMessage shows. */
  readonly publicMessage?: string;

  constructor(message?: string, rpc?: { code?: number; data?: unknown; publicMessage?: string }) {
    super(message);
    this.name = "ImsgRpcResponseError";
    if (rpc?.publicMessage !== undefined) this.publicMessage = rpc.publicMessage;
    if (rpc?.code !== undefined) this.rpcCode = rpc.code;
    if (rpc?.data !== undefined) this.rpcData = rpc.data;
    markDefiniteFailure(this);
  }
}

/** A request that never reached a child: certainly not sent. */
export function notSentError(method: string, why: string): ImsgRpcResponseError {
  const message = `imsg rpc ${method} not sent: ${why}`;
  return new ImsgRpcResponseError(message, { publicMessage: message });
}

interface PendingRequest {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

export interface ImsgRpcConnectionEvents {
  /** A notification (a payload without an id) from the child. */
  onNotification(payload: Record<string, unknown>): void;
  /**
   * The child went away on its own (exit, spawn error, a wedged stdin).
   * Pending requests are already rejected. Not called after {@link kill}.
   */
  onDown(reason: string): void;
}

/**
 * One `imsg rpc` child and its JSON-RPC transport over stdio (newline-
 * delimited JSON): request/response matching, backpressure-aware serialized
 * writes, and the child's lifetime. Owned by {@link ImsgRpcClient}, which runs
 * one for the watch stream and one for mutations.
 */
export class ImsgRpcConnection {
  private stdoutBuffer = "";
  private nextRequestId = 1;
  private pending = new Map<number, PendingRequest>();
  // Settles a request's parked-on-'drain' write link, keyed by request id, so a
  // request timeout/cancel can release its own stuck write (else future writes
  // queue behind a forever-pending drain-wait).
  private writeWaiters = new Map<number, () => void>();
  // Serializes stdin writes to honor backpressure (await 'drain' when write()
  // returns false) instead of buffering without bound.
  private writeChain: Promise<void> = Promise.resolve();
  /** Requests written and not yet settled (a lane restart waits for them). */
  private readonly inFlight = new Set<Promise<unknown>>();
  private down = false;
  /** Timeouts since the child last wrote a line (see HUNG_AFTER_SILENT_TIMEOUTS). */
  private silentTimeouts = 0;
  readonly spawnedAt = Date.now();

  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    private readonly drainWaitTimeoutMs: number,
    private readonly events: ImsgRpcConnectionEvents,
  ) {
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      // A straggler line from a child already given up on must not be
      // dispatched after its replacement took over.
      if (this.down) return;
      this.handleStdout(chunk);
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      const line = chunk.trim();
      if (line) log.debug({ imsg: line }, "imsg rpc stderr");
    });
    // Every pipe needs an 'error' listener. A pipe to a dead child emits
    // 'error' (EPIPE/ERR_STREAM_DESTROYED/ECONNRESET), and an unhandled stream
    // 'error' is an uncaughtException, on which the daemon logs and exits 1. A
    // child torn down while a read receipt or typing tick is mid-write is
    // ordinary. Nothing to recover: the write callback fails the owning
    // request and the exit path rejects everything still pending.
    child.stdin.on("error", (err) => {
      log.debug({ err }, "imsg rpc stdin error (write to a closed child pipe)");
    });
    child.stdout.on("error", (err) => {
      log.debug({ err }, "imsg rpc stdout error (read from a closed child pipe)");
    });
    child.stderr.on("error", (err) => {
      log.debug({ err }, "imsg rpc stderr error (read from a closed child pipe)");
    });
    child.on("error", (err) => {
      log.error({ err }, "imsg rpc child failed to spawn");
      // No pid: the process never started, so nothing written to it can have
      // gone out. The reason ends up in the message of every pending request
      // it rejects, so the short form; the full error is in the line above.
      this.goDown(`spawn error: ${shortErrorMessage(err)}`, child.pid === undefined);
    });
    child.on("exit", (code, signal) => {
      this.goDown(`exited with code ${code} signal ${signal}`, false);
    });
  }

  /** False once the child exited, failed, or was killed. */
  get alive(): boolean {
    return !this.down;
  }

  /** The requests written to this child and not yet settled. */
  inFlightRequests(): Promise<unknown>[] {
    return [...this.inFlight];
  }

  /** Kill the child; pending requests are rejected with `reason`. No onDown. */
  kill(reason: string): void {
    if (this.down) return;
    this.down = true;
    this.rejectAllPending(reason, false);
    this.child.kill();
  }

  private goDown(reason: string, neverStarted: boolean): void {
    if (this.down) return;
    this.down = true;
    this.rejectAllPending(reason, neverStarted);
    this.events.onDown(reason);
  }

  /** Reject every in-flight request (the child can no longer answer them). */
  private rejectAllPending(reason: string, neverStarted: boolean): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const req of pending) {
      clearTimeout(req.timer);
      req.reject(neverStarted
        ? notSentError(req.method, `the imsg rpc child never started (${reason})`)
        : new Error(`imsg rpc child ${reason} while awaiting ${req.method}`));
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const child = this.child;
    if (this.down || !child.stdin.writable) {
      return Promise.reject(notSentError(method, "the imsg rpc child is not running"));
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error(`imsg rpc pending queue full (${MAX_PENDING_REQUESTS}); dropping ${method}`));
    }
    const id = this.nextRequestId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    const sent = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Settle this request's write link if still parked on 'drain', or
        // every future write would queue behind it forever.
        this.writeWaiters.get(id)?.();
        reject(new Error(`imsg rpc ${method} timed out after ${timeoutMs}ms`));
        // The requests it timed out on are never sent again: each may have gone out.
        if (++this.silentTimeouts >= HUNG_AFTER_SILENT_TIMEOUTS && !this.down) {
          log.warn({ timeouts: this.silentTimeouts }, "imsg rpc child answers nothing; restarting it");
          child.kill();
          this.goDown(`unresponsive (${this.silentTimeouts} requests in a row timed out)`, false);
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      // A write failure rejects the request: the response will never come.
      this.enqueueWrite(line, id).catch((err: Error) => {
        const req = this.pending.get(id);
        if (req) {
          this.pending.delete(id);
          clearTimeout(req.timer);
          log.warn({ err, method }, "imsg rpc write failed");
          reject(err instanceof ImsgRpcResponseError
            ? err
            : new Error(`imsg rpc write failed for ${method}: ${shortErrorMessage(err)}`, { cause: err }));
        }
      });
    });
    this.inFlight.add(sent);
    const done = () => { this.inFlight.delete(sent); };
    sent.then(done, done);
    return sent;
  }

  /**
   * Serialized, backpressure-aware stdin writer. When `write()` returns false
   * the pipe buffer is full: the next write waits for 'drain', so Node never
   * buffers an unbounded backlog.
   *
   * `id` is the owning request. If it is no longer pending when this write
   * dequeues (it timed out or was rejected), the write is skipped: a late send
   * after the caller saw a timeout, and perhaps retried, would be a duplicate.
   */
  private enqueueWrite(line: string, id: number): Promise<void> {
    const child = this.child;
    this.writeChain = this.writeChain.then(() => new Promise<void>((resolve, reject) => {
      const req = this.pending.get(id);
      if (!req) {
        resolve();
        return;
      }
      if (!child.stdin.writable) {
        // Nothing written: certainly not sent.
        reject(notSentError(req.method, "stdin is not writable"));
        return;
      }
      let settled = false;
      let onDrain: (() => void) | null = null;
      let onExit: (() => void) | null = null;
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (onDrain) child.stdin.removeListener("drain", onDrain);
        if (onExit) {
          child.removeListener("exit", onExit);
          child.removeListener("close", onExit);
        }
        if (drainTimer) clearTimeout(drainTimer);
        this.writeWaiters.delete(id);
      };
      const finishOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const ok = child.stdin.write(line, (err) => {
        if (err) fail(err);
      });
      // write() false: wait for 'drain', but never forever. The link also
      // settles when
      //  - the child exits or closes (the exit path rejects the request),
      //  - the owning request times out (via writeWaiters), or
      //  - a backstop timeout catches a live child that silently stops
      //    draining: it also takes the child down (the owner restarts it; the
      //    watch replays from the committed cursor), so one wedged pipe can't
      //    stall every future write.
      if (ok) {
        finishOk();
      } else {
        onDrain = finishOk;
        onExit = finishOk;
        child.stdin.once("drain", onDrain);
        child.once("exit", onExit);
        child.once("close", onExit);
        this.writeWaiters.set(id, finishOk);
        drainTimer = setTimeout(() => {
          if (settled) return;
          log.warn({ drainWaitTimeoutMs: this.drainWaitTimeoutMs }, "imsg stdin never drained; restarting the rpc child");
          finishOk();
          if (!this.down) {
            child.kill();
            this.goDown("stdin drain timeout", false);
          }
        }, this.drainWaitTimeoutMs);
        drainTimer.unref?.();
      }
    }));
    // Keep the chain from rejecting (which would poison every later write);
    // per-write failures are surfaced through the returned promise instead.
    const result = this.writeChain;
    this.writeChain = this.writeChain.catch(() => {});
    return result;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline === -1) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      this.silentTimeouts = 0;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(line) as Record<string, unknown>;
      } catch {
        log.warn({ line: line.slice(0, 200) }, "imsg rpc emitted a non-JSON line");
        continue;
      }
      if (payload.id !== undefined && payload.id !== null) {
        this.handleResponse(payload);
      } else {
        this.events.onNotification(payload);
      }
      // A notification handler may have killed this child (watch stream
      // error, gap recovery): stop parsing its buffered output.
      if (this.down) break;
    }
  }

  private handleResponse(payload: Record<string, unknown>): void {
    const id = typeof payload.id === "number" ? payload.id : Number(payload.id);
    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    clearTimeout(req.timer);
    // A response proves the child consumed the request line, so a write link
    // still parked on 'drain' for it settles now; the drain backstop would
    // restart a healthy, answering child.
    this.writeWaiters.get(id)?.();
    if (payload.error) {
      // `data` is free-form in JSON-RPC: imsg sends a string for most
      // refusals and an object for some (e.g. -32004 "Mutation lane blocked").
      const error = payload.error as { code?: number; message?: string; data?: unknown };
      // A string `data` is the human refusal text and stays in the message,
      // verbatim and unclipped: callers match refusal phrases in it
      // (isStickerStagingRefusal). A structured one is diagnostic: it stays out
      // of the message (which can be shown, e.g. as a send_message tool error)
      // and travels as `rpcData`, which the log serializer writes as a field.
      const detail = typeof error.data === "string" && error.data !== "" ? `: ${error.data}` : "";
      const head = `imsg rpc ${req.method} failed (${error.code ?? "?"}) ${typeof error.message === "string" ? error.message : shortErrorMessage(error.message ?? "error")}`;
      req.reject(new ImsgRpcResponseError(`${head}${detail}`, { code: error.code, data: error.data, publicMessage: head }));
    } else {
      req.resolve((payload.result ?? {}) as Record<string, unknown>);
    }
  }
}
