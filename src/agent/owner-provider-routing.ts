import { SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import type { OpenTaskBridge } from "./acp/task-bridge-server.js";
import { ownerT } from "../i18n/index.js";
import { config } from "../config.js";
import { litellmRoutesModel } from "../litellm.js";
import { canonicalModelId } from "../models.js";
import { CodexOwnerTurnError, runCodexOwnerTurn } from "./codex-owner-turn.js";
import { ProviderQuotaMonitor, readConfiguredClaudeProviderQuota, type SubscriptionProvider } from "./provider-quotas.js";
import { SdkResultError } from "./sdk-result.js";
import { defuseAttachmentTags } from "./text-utils.js";
import { filterScaffoldLeak } from "./scaffold-filter.js";
import type { OwnerProviderHistory } from "./owner-provider-history.js";
import type { RunWithRetryRequest } from "./turn-runner.js";

let monitor: ProviderQuotaMonitor | undefined;
let preferred: SubscriptionProvider | undefined;
let monitoredProfiles: unknown;

export function getOwnerSubscriptionMonitor(): ProviderQuotaMonitor | undefined {
  const settings = config.subscriptionRouting;
  const next = settings?.enabled && config.auth?.method === "subscription" && !config.auth.error
    && !litellmRoutesModel(config.litellm, canonicalModelId(config.model)) ? settings.preferred : undefined;
  const profiles = config.auth && "profiles" in config.auth ? config.auth.profiles : undefined;
  if (next !== preferred || monitoredProfiles !== profiles) {
    monitor?.stop();
    preferred = next;
    monitoredProfiles = profiles;
    monitor = next ? new ProviderQuotaMonitor({
      preferred: next, liveClaude: profiles !== undefined, readClaude: () => readConfiguredClaudeProviderQuota(profiles),
    }) : undefined;
  }
  return monitor;
}

interface RouteOptions {
  quota: Pick<ProviderQuotaMonitor, "forTurn" | "rows" | "refresh" | "reject">;
  input: string;
  history: ReturnType<OwnerProviderHistory["read"]> | (() => ReturnType<OwnerProviderHistory["read"]>);
  signal: AbortSignal;
  canUse(): boolean;
  runCodex?: typeof runCodexOwnerTurn;
  openBridge?: (noteToolUse: () => void) => Promise<OpenTaskBridge>;
}

export type OwnerTurnExecution = ReturnType<typeof ownerTurnExecution>;
export function ownerTurnExecution(opts: RouteOptions) {
  let provider: SubscriptionProvider | undefined;
  let handedOff = false;
  let localNotesRead = false;
  let answer: string | undefined;
  let toolRan = false;
  let exchanges: ReturnType<OwnerProviderHistory["read"]> = [];


  function check() {
    if (opts.signal.aborted) throw new Error("The owner subscription turn was stopped.");
    if (!opts.canUse()) throw new Error("The audience or session changed before the subscription handoff.");
  }

  return {
    async prepare(): Promise<boolean> {
      if (opts.signal.aborted) return false;
      check();
      exchanges = typeof opts.history === "function" ? opts.history() : opts.history;
      provider = await opts.quota.forTurn();
      if (opts.signal.aborted) return false;
      check();
      if (!provider) throw new Error(ownerT("usage")("providers.noRoute"));
      return provider === "claude";
    },
    get context(): string {
      const lastClaude = exchanges.map((entry) => entry.provider).lastIndexOf("claude");
      const missing = exchanges.slice(lastClaude + 1);
      return missing.length ? "Recent owner conversation on Codex (previous messages, for context):\n"
        + JSON.stringify(missing.map(({ input, answer }) => ({ user: input, assistant: answer }))) + "\n\n" : "";
    },
    usedLocalNotes: () => localNotesRead,
    result: () => (provider && answer ? { provider, answer } : undefined),
    async run(req: RunWithRetryRequest, runClaude: (req: RunWithRetryRequest) => Promise<string>): Promise<string> {
      const attempt = async (): Promise<string> => {
        check();
        if (provider === "claude") {
          localNotesRead = true;
          return runClaude(req);
        }
        localNotesRead = false;
        const bridge = await opts.openBridge?.(() => { toolRan = true; });
        try {
          check();
          let noTools = false;
          const output = await (opts.runCodex ?? runCodexOwnerTurn)({
            onToolsUnavailable: () => { noTools = true; },
            ...(bridge ? { bridge: bridge.mcpServer } : {}),
            text: opts.input, signal: opts.signal,
            history: exchanges.flatMap((entry) => [
              { role: "user" as const, text: entry.input }, { role: "assistant" as const, text: entry.answer },
            ]),
            onHandedOff: () => { handedOff = true; req.onPromptHandedOff?.(); },
            ...(req.images?.length ? { images: req.images.map((img) => ({ data: Buffer.from(img.data, "base64"), mimeType: img.mediaType })) } : {}),
          });
          // Codex has no Tomo file-attachment capability; returning an untrusted path must never make one.
          const reply = defuseAttachmentTags(filterScaffoldLeak(output).text);
          return noTools ? reply + "\n\n" + ownerT("usage")("providers.noTools") : reply;
        } finally {
          await bridge?.close();
        }
      };
      try {
        try {
          answer = await attempt();
        } catch (err) {
          check();
          const from = provider;
          const codexFailure = from === "codex" && err instanceof CodexOwnerTurnError && err.canRetry
            && (err.kind === "quota" || err.kind === "failed");
          const claudeFailure = from === "claude" && err instanceof SdkResultError && !err.partialReply
            && err.apiError?.kind === "rate_limit" && err.apiError.nothingRan;
          if ((!codexFailure && !claudeFailure) || toolRan || req.hasShipped?.()) throw err;
          // A transient 429, per-model cap or ETIMEDOUT must not move a private conversation.
          await opts.quota.refresh();
          check();
          if (from === "codex" && err instanceof CodexOwnerTurnError && err.kind === "quota") {
            opts.quota.reject("codex");
          }
          const other = from === "claude" ? "codex" : "claude";
          const rows = opts.quota.rows();
          if (!rows.some((r) => r.provider === from && r.state === "exhausted")
            || !rows.some((r) => r.provider === other && r.state === "available")) throw err;
          provider = other;
          answer = await attempt();
        }
      } catch (err) {
        if (opts.signal.aborted) {
          if (opts.signal.reason === "shutdown") {
            if (!handedOff) return SHUTDOWN_NOT_PROCESSED;
            req.onShutdownInterrupted?.();
          } else if (opts.signal.reason === "rewind" || opts.signal.reason === "new") {
            req.onRewound?.();
          } else if (req.replyContext) {
            req.replyContext.stopped = true;
          }
          return "NO_REPLY";
        }
        throw err;
      }
      return answer;
    },
  };
}
