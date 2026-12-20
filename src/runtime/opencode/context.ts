/**
 * Tomo's context management for one OpenCode conversation: the view the
 * model is sent (context-view.ts) over the record Tomo keeps
 * (context-store.ts), and the three ways the record changes:
 *
 * - a rollup (`lcm_rollup`): the range `lcm/blocks.ts` resolves for a level
 *   and period becomes one summary block the model wrote;
 * - a prune (`lcm_prune`): tool results up to the newest message the model
 *   has seen become placeholders;
 * - a forced compaction, when the provider refused a request as too long:
 *   prune, then the oldest raw stretches are summarized by a separate call to
 *   the session's own model, with the summary prompt of the Claude path's
 *   forced compaction (lcm/force-summary-prompt.ts), until the view is under
 *   `FORCE_COMPACT_SAFE_PCT` of the window.
 *
 * A change applies from the next model call on, the next step of the running
 * turn included: OpenCode rebuilds every request from its stored history and
 * the context hook renders the view anew. So none of the Claude path's
 * machinery for rewriting a transcript under a live session exists here (no
 * reload, no chain check, no compact reservation): the record is written in
 * one synchronous call, and the conversation never stops.
 *
 * What the model has seen is what this works on: the messages of the last
 * model call (`view`), positions and ids alike. Only the creation times come
 * from the host (`sessions.context`), for the periods a rollup is about.
 *
 * A broken record. The record holds summaries of the owner's own
 * conversation; it guards nothing. So a record that does not fit the
 * conversation (corrupt, unknown format, another conversation's, an id the
 * history does not have) does not stop the session, and is not taken for an
 * empty one without a word: the error is logged with the file, the file is
 * set aside as `<name>.broken-<ms>` when it can be moved, the owner is told
 * once (`onBroken`), and that call is sent the plain stored history. The next
 * overflow compacts it again. A record that cannot be moved keeps failing
 * quietly (plain history every call, one notice), and nothing is written
 * over it until it is readable or gone: a forced compaction refuses
 * (`stuck`), and a rollup or prune fails on the record itself, saying why.
 *
 * An unreadable record is not a broken one (unreadable is not empty): a file
 * that could not be opened or read (EMFILE, EIO, EACCES) was never seen, so
 * it is left where it is and nothing is written over it. The call is sent
 * the view over the last good state this process read or wrote
 * (`OpencodeContextStore.lastGood`), or the plain history when there is none;
 * a forced compaction refuses, and a rollup or prune fails on the record. The
 * owner is told once (`unreadable` on the notice), and again only after it
 * was readable in between.
 */
import { config } from "../../config.js";
import { log } from "../../logger.js";
import { duePromotionsIn, resolveBlockRangeIn, summaryBudgetCheck, type BlockLevel, type DuePromotion } from "../../lcm/blocks.js";
import { FORCE_COMPACT_MAX_INPUT_TOKENS, FORCE_COMPACT_MAX_ROUNDS, FORCE_COMPACT_MIN_TAIL, FORCE_COMPACT_SAFE_PCT, summaryRejection, type StretchForSummary } from "../../lcm/force-compact.js";
import { DEFAULT_PRUNE_MIN_SIZE } from "../../lcm/prune-tools.js";
import { estimateTokens } from "../../lcm/stats.js";
import { errorMessage } from "../../error-text.js";
import { ContextStoreError, EMPTY_CONTEXT, type ContextState, type OpencodeContextStore } from "./context-store.js";
import { conversationView, idBefore, turnMessageId, newestId, prunable, renderView, selectForcedStretch, summaryInput, withBlock, withPruneMark, ContextViewError, INSTRUCTION_CARRY_CHARS, type DroppedInstructions } from "./context-view.js";

/** When each stored message of a conversation was created: what `sessions.context` answers, as far as it is read here. */
export type StoredMessages = ReadonlyArray<{ id?: unknown; time?: { created?: unknown } }>;

export interface OpencodeContextDeps {
  store: OpencodeContextStore;
  /** Tomo's session key. */
  key: string;
  /** OpenCode's id of the conversation. */
  sessionID: string;
  /** The conversation's stored messages (`sessions.context`). */
  storedMessages: () => Promise<StoredMessages>;
  /** One summary call to the session's own model: the stretch in, the block's text out. Throws on any failure, and when `signal` aborts. */
  summarize?: (stretch: StretchForSummary, signal?: AbortSignal) => Promise<string>;
  /**
   * Whether a stretch whose summary failed may be archived behind a
   * placeholder pointing at `recall_conversation` (default true). False for
   * an owner's task: it has no such tool, so the stretch stays raw.
   */
  archive?: boolean;
  /** The record could not be used (see "A broken record" in the header): told once until it can be again. */
  onBroken?: (broken: BrokenRecord) => void;
}

/** What the owner is told about a record that could not be used. */
export interface BrokenRecord {
  key: string;
  path: string;
  /** Where it was moved; undefined when it could not be, or was not (`unreadable`). */
  movedTo: string | undefined;
  reason: string;
  /** It could not be read at all, so it was left where it is ("An unreadable record" in the header). */
  unreadable?: boolean;
}

export type RollupOutcome =
  | { status: "empty" }
  | { status: "ok"; blockTag: string; description: string; messages: number; blocksReplaced: number; tokensBefore: number; tokensAfter: number; summaryTokens: number; summaryBudget: number; overBudget: boolean };

export interface PruneOutcome {
  results: number;
  chars: number;
  dryRun: boolean;
}

export interface ForceCompactStepReport {
  from: string;
  to: string;
  events: number;
  blockTag?: string;
}

export interface ForceCompactOutcome {
  beforeTokens: number;
  afterTokens: number;
  window: number | undefined;
  pruned: { results: number; chars: number } | null;
  summarized: ForceCompactStepReport[];
  archived: ForceCompactStepReport[];
  reachedSafe: boolean;
}

/** Why a context operation could not run: the model reads it. */
export class ContextUnavailableError extends Error {}

export class OpencodeContext {
  /** The messages of the last model call, as OpenCode handed them over. */
  private seen: readonly unknown[] | undefined;
  /** The system parts and tools of the last model call: the part of the request that is not messages. */
  private request: { system?: unknown; tools?: unknown } = {};
  private lastView: unknown[] | undefined;
  /** The id OpenCode gave the turn in flight's prompt, when it said. */
  private promptId: string | undefined;
  /** The owner was told the record is broken, it could not be moved, and it has not been usable since. */
  private brokenTold = false;
  /**
   * How many characters of instruction files under blocks the view carries:
   * 0 once a forced compaction could not reach its safe line with them
   * (`compact`), for as long as this conversation is open (a restart carries
   * them again, and the next overflow drops them again).
   */
  private carryChars = INSTRUCTION_CARRY_CHARS;
  /** How many instruction files the view last left out (`toldDropped`). */
  private droppedTold = 0;
  /** A record that could not be used nor moved aside is in place: no forced compaction writes over it ("A broken record"). */
  private stuck = false;
  /** The owner was told the record cannot be read, and it has not been readable since ("An unreadable record"). */
  private unreadableTold = false;

  constructor(private readonly deps: OpencodeContextDeps) {}

  get key(): string {
    return this.deps.key;
  }

  get sessionID(): string {
    return this.deps.sessionID;
  }

  /** Tomo's record. Throws `ContextStoreError` when it cannot be read. */
  state(): ContextState {
    return this.deps.store.read(this.deps.key, this.deps.sessionID);
  }

  /**
   * The messages to send for one model call (the context hook): the plain
   * `messages` when the record cannot be used ("A broken record" in the header).
   */
  view(messages: readonly unknown[], request: { system?: unknown; tools?: unknown } = {}): unknown[] {
    let rendered: unknown[];
    try {
      let dropped: DroppedInstructions | undefined;
      rendered = renderView(messages, this.state(), (d) => { dropped = d; }, this.carryChars);
      this.toldDropped(dropped);
      this.brokenTold = false;
      this.stuck = false;
      this.unreadableTold = false;
    } catch (err) {
      rendered = isUnreadable(err) ? this.unreadable(err, messages) : (this.broken(err), [...messages]);
    }
    this.seen = messages;
    this.request = request;
    this.lastView = rendered;
    return rendered;
  }

  /** Logs the instruction files the view leaves out, once for each new count (not on every model call). */
  private toldDropped(dropped: DroppedInstructions | undefined): void {
    const count = dropped?.count ?? 0;
    if (dropped && count !== this.droppedTold) {
      log.warn({ key: this.deps.key, dropped: dropped.count, chars: dropped.chars, budget: INSTRUCTION_CARRY_CHARS }, "OpenCode context: instruction files under summary blocks exceed what the view carries; the oldest are left out");
    }
    this.droppedTold = count;
  }

  /** The turn in flight's prompt was stored as `id` (`sessions.prompt`'s answer): the boundary of a forced compaction. */
  turnStarted(id: string | undefined): void {
    this.promptId = id;
  }

  /** What `turnStarted` was last told. */
  get turnPromptId(): string | undefined {
    return this.promptId;
  }

  /**
   * See "An unreadable record" in the header: the file stays as it is. The view over the last
   * good state when there is one (and it fits these messages), else the plain
   * messages.
   */
  private unreadable(err: ContextStoreError, messages: readonly unknown[]): unknown[] {
    const path = this.deps.store.path(this.deps.key, this.deps.sessionID);
    const lastGood = this.deps.store.lastGood(this.deps.key, this.deps.sessionID);
    let rendered: unknown[] | undefined;
    if (lastGood) {
      try { rendered = renderView(messages, lastGood, undefined, this.carryChars); } catch { rendered = undefined; }
    }
    if (this.unreadableTold) return rendered ?? [...messages];
    this.unreadableTold = true;
    log.error({ err, key: this.deps.key, path, lastGood: rendered !== undefined }, "OpenCode context: the record cannot be read; it is left as it is, and this call is sent the last good state or the plain history");
    try {
      this.deps.onBroken?.({ key: this.deps.key, path, movedTo: undefined, reason: err.reason, unreadable: true });
    } catch (notifyErr) {
      log.warn({ err: notifyErr, key: this.deps.key }, "OpenCode context: could not tell the owner about the unreadable record");
    }
    return rendered ?? [...messages];
  }

  /** See "A broken record" in the header. */
  private broken(err: unknown): void {
    const path = this.deps.store.path(this.deps.key, this.deps.sessionID);
    const movedTo = this.deps.store.setAside(this.deps.key, this.deps.sessionID);
    log.error({ err, key: this.deps.key, path, movedTo }, "OpenCode context: the record cannot be used; this call is sent the plain history");
    this.stuck = movedTo === undefined;
    if (this.brokenTold) return;
    // A record set aside is gone: one that breaks later is news. One still in place is told about once.
    this.brokenTold = movedTo === undefined;
    try {
      this.deps.onBroken?.({ key: this.deps.key, path, movedTo, reason: err instanceof ContextStoreError ? err.reason : errorMessage(err) });
    } catch (notifyErr) {
      log.warn({ err: notifyErr, key: this.deps.key }, "OpenCode context: could not tell the owner about the broken record");
    }
  }

  private write(state: ContextState): void {
    this.deps.store.write(this.deps.key, this.deps.sessionID, state);
  }

  /** An estimate of the last request in tokens: the view, the system parts and the tools. Undefined before the first model call. */
  viewTokens(): number | undefined {
    if (!this.lastView) return undefined;
    return estimateTokens(JSON.stringify(this.lastView)) + this.overheadTokens();
  }

  private overheadTokens(): number {
    return estimateTokens(JSON.stringify(this.request.system ?? "")) + estimateTokens(JSON.stringify(this.request.tools ?? ""));
  }

  /** The summary blocks, oldest first. */
  blocks(): ContextState["blocks"] {
    return this.state().blocks;
  }

  private messages(): readonly unknown[] {
    if (!this.seen) throw new ContextUnavailableError("No model call of this conversation has been seen yet, so there is nothing to work on.");
    return this.seen;
  }

  private async times(): Promise<Map<string, number>> {
    const stored = await this.deps.storedMessages();
    const times = new Map<string, number>();
    for (const message of Array.isArray(stored) ? stored : []) {
      const created = message?.time?.created;
      if (typeof message?.id === "string" && typeof created === "number" && Number.isFinite(created)) times.set(message.id, created);
    }
    return times;
  }

  private async conversation(messages: readonly unknown[]): Promise<ReturnType<typeof conversationView>> {
    const times = await this.times();
    return conversationView(messages, this.state(), times);
  }

  /**
   * Replace a period with the model's summary of it: the range
   * `resolveBlockRange` would take on the Claude path, by the same rules
   * (`resolveBlockRangeIn`), over this conversation's view.
   */
  async rollup(level: BlockLevel, period: string | undefined, summary: string): Promise<RollupOutcome> {
    const messages = this.messages();
    const view = await this.conversation(messages);
    const range = resolveBlockRangeIn(view.events, level, period);
    if (!range) return { status: "empty" };
    if (view.events[range.fromIdx]?.uuid !== range.firstUuid || view.events[range.toIdx]?.uuid !== range.lastUuid) {
      throw new ContextViewError("The range to roll up moved while it was being resolved.");
    }
    const state = this.state();
    const tokensBefore = this.estimate(messages, state);
    const blocksReplaced = view.spans.slice(range.fromIdx, range.toIdx + 1).filter((span) => span.block).length;
    const next = withBlock(messages, state, view, range.fromIdx, range.toIdx, {
      tag: range.blockTag, level, period: range.blockTag.slice(level.length + 1), text: summary, createdAt: new Date().toISOString(),
    });
    this.write(next);
    const budget = summaryBudgetCheck(level, summary);
    const messagesCovered = next.blocks.find((block) => block.tag === range.blockTag)?.messages ?? 0;
    log.info({ key: this.deps.key, blockTag: range.blockTag, messages: messagesCovered, blocksReplaced }, "OpenCode context: block written");
    return {
      status: "ok", blockTag: range.blockTag, description: range.description, messages: messagesCovered, blocksReplaced,
      tokensBefore, tokensAfter: this.estimate(messages, next),
      summaryTokens: budget.tokens, summaryBudget: budget.budget, overBudget: budget.overBudget,
    };
  }

  /** Tool results through the newest message the model has seen become placeholders (or, dry, what that would take out). */
  prune(options: { minChars?: number; images?: boolean; dryRun?: boolean } = {}): PruneOutcome {
    const messages = this.messages();
    const state = this.state();
    const settings = { minChars: options.minChars ?? DEFAULT_PRUNE_MIN_SIZE, images: options.images !== false };
    const dryRun = options.dryRun === true;
    const through = newestId(messages);
    if (through === undefined) return { results: 0, chars: 0, dryRun };
    const mark = { through, ...settings };
    const counted = prunable(messages, state, mark);
    if (!dryRun && counted.results > 0) {
      this.write(withPruneMark(messages, state, mark));
      log.info({ key: this.deps.key, results: counted.results, chars: counted.chars }, "OpenCode context: tool results pruned");
    }
    return { ...counted, dryRun };
  }

  /** Tokens a default prune would take out of the view now. 0 before the first model call. */
  prunableTokens(): number {
    const through = this.seen ? newestId(this.seen) : undefined;
    if (!this.seen || through === undefined) return 0;
    return Math.ceil(prunable(this.seen, this.state(), { through, minChars: DEFAULT_PRUNE_MIN_SIZE, images: true }).chars / 4);
  }

  /** Whether a rollup of `level` (its default period) would find anything. */
  async rangeAvailable(level: BlockLevel): Promise<boolean> {
    const view = await this.conversation(this.messages());
    return resolveBlockRangeIn(view.events, level, undefined) !== null;
  }

  /** The rollups due in this conversation, oldest first (`findDuePromotions`'s rules). */
  async duePromotions(): Promise<DuePromotion[]> {
    const view = await this.conversation(this.messages());
    return duePromotionsIn(view.events);
  }

  private estimate(messages: readonly unknown[], state: ContextState): number {
    return estimateTokens(JSON.stringify(renderView(messages, state, undefined, this.carryChars))) + this.overheadTokens();
  }

  /**
   * The provider refused the last request as too long. Prune, then summarize
   * the oldest raw stretches (a failed summary leaves a placeholder that says
   * where to look) until the view is under the safe line of `window`, at most
   * `FORCE_COMPACT_MAX_ROUNDS` stretches; with no window known, one. The
   * prune stops before the turn's own user message. A broken record is set
   * aside and the plain history compacted; one that cannot be moved is not
   * written over. Neither the prune nor a summary reaches into the turn in
   * flight (its user message and after). `signal` (the owner's Stop) aborts
   * the summary call and writes nothing more; `onRound` is called after each
   * stretch written. Null when there is nothing to work on (no model call
   * seen) or the record cannot be written.
   */
  async forceCompact(window: number | undefined, signal?: AbortSignal, onRound?: () => void): Promise<ForceCompactOutcome | null> {
    if (!this.seen) return null;
    const messages = this.seen;
    let state: ContextState;
    try {
      state = this.state();
      renderView(messages, state);
    } catch (err) {
      if (isUnreadable(err)) {
        // Not known to be damaged: nothing is written over it ("An unreadable record").
        log.error({ err, key: this.deps.key }, "OpenCode context: the record cannot be read; no forced compaction over it");
        return null;
      }
      // The model was sent the plain history ("A broken record"): compact that.
      this.broken(err);
      state = EMPTY_CONTEXT;
    }
    if (this.stuck) {
      log.error({ key: this.deps.key }, "OpenCode context: the record could not be used nor moved aside; no forced compaction over it");
      return null;
    }
    try {
      return await this.compact(messages, state, window, signal, onRound);
    } catch (err) {
      log.error({ err, key: this.deps.key }, "OpenCode context: the forced compaction failed");
      return null;
    }
  }

  private async compact(messages: readonly unknown[], start: ContextState, window: number | undefined, signal: AbortSignal | undefined, onRound: (() => void) | undefined): Promise<ForceCompactOutcome | null> {
    let state = start;
    const safe = window ? Math.floor((window * FORCE_COMPACT_SAFE_PCT) / 100) : undefined;
    const beforeTokens = this.estimate(messages, state);
    const outcome: ForceCompactOutcome = { beforeTokens, afterTokens: beforeTokens, window, pruned: null, summarized: [], archived: [], reachedSafe: false };
    const under = (): boolean => safe !== undefined && outcome.afterTokens <= safe;

    // Up to the turn in flight, not into it: the results the model just received are what it is working on.
    const inFlight = turnMessageId(messages, this.promptId);
    const through = idBefore(messages, inFlight);
    const mark = through === undefined ? undefined : { through, minChars: DEFAULT_PRUNE_MIN_SIZE, images: true };
    const counted = mark ? prunable(messages, state, mark) : { results: 0, chars: 0 };
    if (mark && counted.results > 0) {
      state = withPruneMark(messages, state, mark);
      this.write(state);
      outcome.pruned = counted;
      outcome.afterTokens = this.estimate(messages, state);
    }

    const rounds = safe === undefined ? 1 : FORCE_COMPACT_MAX_ROUNDS;
    for (let round = 0; round < rounds && !under() && !signal?.aborted; round++) {
      const view = await this.conversation(messages);
      state = this.state();
      const stopBefore = inFlight === undefined ? -1 : view.events.findIndex((event) => event.uuid === inFlight);
      const stretch = selectForcedStretch(messages, view, {
        freshTail: config.lcm.dailyFreshTail, minTail: FORCE_COMPACT_MIN_TAIL, maxInputTokens: FORCE_COMPACT_MAX_INPUT_TOKENS,
        ...(stopBefore >= 0 ? { stopBefore } : {}),
      });
      if (!stretch) break;
      const forSummary: StretchForSummary = { from: stretch.from, to: stretch.to, events: stretch.events, label: stretch.label, text: summaryInput(messages, view, stretch.fromIdx, stretch.toIdx) };
      let summary: string | null = null;
      let why: string | null = "no summary model";
      if (this.deps.summarize) {
        try {
          summary = await this.deps.summarize(forSummary, signal);
          why = summaryRejection(summary);
        } catch (err) {
          why = errorMessage(err);
        }
      }
      // Stopped: nothing is written for a summary nobody waited for.
      if (signal?.aborted) break;
      if (why !== null && this.deps.archive === false) {
        // Nothing to look an archived stretch up with: it stays as it is, and the overflow fails the turn if nothing else helped.
        log.warn({ key: this.deps.key, why }, "OpenCode context: the forced summary failed; the stretch stays raw (no recall here)");
        break;
      }
      const step: ForceCompactStepReport = { from: stretch.from, to: stretch.to, events: stretch.events, ...(stretch.tag ? { blockTag: stretch.tag } : {}) };
      // A day's block the stretch absorbs is not lost with a failed summary (as `forceArchivePlaceholder`).
      const absorbed = view.spans[stretch.fromIdx]?.block;
      const text = why === null ? summary!.trim() : archivedPlaceholder(stretch) + (absorbed ? `\n\nEarlier summary of this day, kept as it was:\n${absorbed.text}` : "");
      if (why !== null) log.warn({ key: this.deps.key, why }, "OpenCode context: the forced summary failed; the stretch is archived with a placeholder");
      const after = withBlock(messages, state, view, stretch.fromIdx, stretch.toIdx, {
        ...(stretch.tag ? { tag: stretch.tag, level: "daily" as const, period: stretch.period } : {}),
        text, createdAt: new Date().toISOString(), forced: true,
      });
      this.write(after);
      state = after;
      (why === null ? outcome.summarized : outcome.archived).push(step);
      outcome.afterTokens = this.estimate(messages, after);
      onRound?.();
    }
    // Still over the line: the carried instruction files go too (context-view.ts, "Instruction files").
    if (safe !== undefined && !under() && !signal?.aborted && this.carryChars > 0) {
      const withFiles = outcome.afterTokens;
      this.carryChars = 0;
      const without = this.estimate(messages, state);
      if (without < withFiles) {
        outcome.afterTokens = without;
        log.warn({ key: this.deps.key, before: withFiles, after: without, window }, "OpenCode context: still over the safe line after the forced summary; instruction files under summary blocks are left out of the view from now on");
      } else {
        // None was carried: nothing to give up.
        this.carryChars = INSTRUCTION_CARRY_CHARS;
      }
    }
    outcome.reachedSafe = under();
    log.warn({ key: this.deps.key, before: outcome.beforeTokens, after: outcome.afterTokens, window, summarized: outcome.summarized.length, archived: outcome.archived.length, pruned: outcome.pruned?.results ?? 0 }, "OpenCode context: forced compaction");
    return outcome;
  }
}

/** A record that could not be opened or read: not a damaged one (context-store.ts). */
function isUnreadable(err: unknown): err is ContextStoreError {
  return err instanceof ContextStoreError && err.unreadable;
}

function archivedPlaceholder(stretch: { events: number; from: string; to: string }): string {
  return `[force-archived ${stretch.events} messages from ${stretch.from} to ${stretch.to} without a summary; use recall_conversation to look them up]`;
}

/** The conversation each session key has open on OpenCode, with its context: what the lcm tools and the nudges act on. */
export class OpencodeContexts {
  private readonly byKey = new Map<string, OpencodeContext>();

  constructor(readonly store: OpencodeContextStore, private readonly onBroken?: (broken: BrokenRecord) => void) {}

  /** The context of a conversation being opened for `key`: from now on the one `forKey` answers. */
  open(deps: Omit<OpencodeContextDeps, "store" | "onBroken">): OpencodeContext {
    const context = new OpencodeContext({ ...deps, store: this.store, ...(this.onBroken ? { onBroken: this.onBroken } : {}) });
    this.byKey.set(deps.key, context);
    return context;
  }

  /** The conversation is no longer open; another opened since keeps its place. */
  close(context: OpencodeContext): void {
    if (this.byKey.get(context.key) === context) this.byKey.delete(context.key);
  }

  forKey(key: string): OpencodeContext | undefined {
    return this.byKey.get(key);
  }
}
