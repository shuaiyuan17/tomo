import type { spawn as nodeSpawn } from "node:child_process";
import type { ServiceLookup } from "./imsg-satellite.js";
import type { AttachmentLookup } from "./imsg-attachment-lookup.js";
import type { HeicTargetFormat } from "./heic.js";
import type { ImsgCapabilities } from "./imsg-rpc.js";
import type { VoiceTranscriber } from "../voice/inbound.js";
import type { CloneFile, InboundStoragePolicy } from "./inbound-storage.js";
import type { ShelfLinkOptions } from "./shelf-links.js";

export interface ImsgChannelConfig {
  /** Path to the imsg binary. Defaults to "imsg" (resolved via PATH). */
  cliPath?: string;
  /** Optional chat.db path forwarded as `imsg rpc --db`. */
  dbPath?: string;
  /** Base directory where inbound images are persisted. If omitted, images are not saved to disk. */
  imageStoreBaseDir?: string;
  /** Undefined: off, with no fallback to `imageStoreBaseDir` (the default lives in config.ts alone, or `saveInboundFiles: false` would still write). */
  fileStoreBaseDir?: string;
  /** Transcribes a saved Audio Message on this Mac. Unset: the file notice only. */
  transcribeVoice?: VoiceTranscriber;
  /** Test seam: how long an audio attachment still landing is waited for. Default AUDIO_ARRIVAL_WAIT_MS. */
  audioArrivalWaitMs?: number;
  /** Test seam: size, daily and free-space limits for stored files. Default DEFAULT_STORAGE_POLICY. */
  storagePolicy?: InboundStoragePolicy;
  /** Test seam: the copy-on-write copy. Default cloneFile (APFS). */
  cloneFile?: CloneFile;
  /** Override {@link DEFERRED_FILE_TIMEOUT_MS}. Tests only. */
  deferredFileTimeoutMs?: number;
  /** Persistent cache for inbound message GUIDs. Null/undefined keeps it in memory only. */
  dedupeStorePath?: string | null;
  /** Persistent watch cursor (last seen chat.db rowid). Null/undefined keeps it in memory only. */
  cursorStorePath?: string | null;
  /** Shelf links in what is sent become words, and the owner's private chat gets the files (shelf-links.ts). Unset: sent as written. */
  shelfLinks?: ShelfLinkOptions;
  /** Read at each use; lets the channel see the account holds one and drop Tomo's own echoes (imsg-self-echo.ts). */
  ownerHandles?: () => readonly string[];
  /** Where those checks are written for `tomo status`. Null/undefined: not written. */
  checksStatePath?: string | null;
  /** Test seam: opens chat.db read-only for the startup address check. Defaults to node:sqlite. */
  openChatDb?: (path: string) => {
    prepare(sql: string): {
      all(...params: unknown[]): Array<Record<string, unknown>>;
      get(...params: unknown[]): Record<string, unknown> | undefined;
      setReadBigInts?(on: boolean): void;
    };
    close(): void;
  };
  /** Rows the watch stream never handled (imsg-inbound-watchdog.ts). Default 2 minutes; 0 turns it off. */
  inboundWatchdogIntervalMs?: number;
  /** Test seam: replacement for child_process.spawn. */
  spawnFn?: typeof nodeSpawn;
  /** Test seam: replacement for the `imsg status --json` capability probe. */
  probeCapabilities?: () => Promise<ImsgCapabilities>;
  /** Test seam: restart backoff schedule. */
  restartDelaysMs?: number[];
  /** Test seam: how long a row must keep failing before it is skipped. */
  rowGiveUpMs?: number;
  /** Test seam: silent retry schedule for a degraded startup capability probe. */
  capabilityRetryDelaysMs?: number[];
  /** Test seam: rate-limit floor between on-demand capability re-probes. */
  capabilityReprobeMinIntervalMs?: number;
  /** Max time to wait for a `drain` on a parked write before treating the child
   *  as wedged and restarting it. Default 10s. */
  drainWaitTimeoutMs?: number;
  /** Lane-blocked (-32004) restarts of the mutation child allowed per window
   *  before the client stops restarting it and tells the owner. Default 3. */
  laneRestartLimit?: number;
  /** The window for {@link laneRestartLimit}. Default 10 minutes. */
  laneRestartWindowMs?: number;
  /** Test seam: service lookup for satellite detection; defaults to read-only chat.db. */
  serviceLookup?: ServiceLookup;
  /** Test seam: returns a temp file the channel reads and unlinks, or null; defaults to `sips`. */
  convertHeic?: (srcPath: string, format: HeicTargetFormat, timeoutMs?: number) => Promise<string | null>;
  /** Override {@link MESSAGE_CONVERSION_BUDGET_MS}. Tests only. */
  conversionBudgetMs?: number;
  /** Override {@link DEFERRED_ATTACHMENT_POLL_INTERVAL_MS}. Tests only. */
  deferredAttachmentPollIntervalMs?: number;
  /** Override {@link DEFERRED_ATTACHMENT_TIMEOUT_MS}. Tests only. */
  deferredAttachmentTimeoutMs?: number;
  /** Override {@link DEFERRED_FOLLOWUP_DISPATCH_TIMEOUT_MS}. Tests only. */
  deferredFollowUpDispatchTimeoutMs?: number;
  /** Override {@link DEFERRED_CHECK_STOP_WAIT_MS}. Tests only. */
  deferredCheckStopWaitMs?: number;
  /** Override {@link MAX_DEFERRED_ATTACHMENT_WATCHES}. Tests only. */
  maxDeferredAttachmentWatches?: number;
  /** Test seam: re-reads attachment rows when a deferred one had no path; defaults to read-only chat.db. */
  attachmentLookup?: AttachmentLookup;
  /** Test seam: null when unknown; defaults to `sips -g hasAlpha`. */
  probeHeicAlpha?: (srcPath: string, timeoutMs?: number) => Promise<boolean | null>;
}
