import type { AllDeps } from "../all-deps.js";
import type { IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import { errorMessage } from "../error-text.js";
import { ownerT } from "../i18n/index.js";
import { log } from "../logger.js";
import { pickedAnswer, pickedIndex, pickedLine, questionForOwner, type Choices, type QuestionOption } from "../owner-questions/options.js";
import { OwnerQuestionStore, type OwnerQuestion, type QuestionState, type WithdrawReason } from "../owner-questions/store.js";
import { isSpaceSessionKey, matchesChannelBinding } from "../sessions/keys.js";
import { scopeTools } from "./subsessions/scope-tools.js";
import type { SubsessionRecord } from "./subsessions/types.js";
import { prepareToolText } from "./block-render.js";
import { DOORBELL_CHANNEL_NAME } from "./doorbell.js";
import type { SessionStore } from "../sessions/index.js";
import { answerRecorded } from "./web-requests.js";
import type { ProactiveSendService } from "./proactive-send.js";
import { extractAttachments, UNSEEN } from "./text-utils.js";

/** The question a task waits on now. */
interface TaskQuestion { id: string; askedAt: number; title: string; text: string }

interface OwnerQuestionsDeps {
  openStore(changed: (id: number) => void): OwnerQuestionStore;
  send: Pick<ProactiveSendService, "sendToSession" | "postToFeed">;
  /** What the task waits on, when it is a task of `conversation` (any, when absent) that waits on a question. Throws when the table cannot be read. */
  taskQuestion(id: string, conversation?: string): TaskQuestion | undefined;
  /** What the task is called, whatever became of it. */
  taskTitle(id: string): string | undefined;
  /** Is the message that answered it, by this browser request, in the transcript? Undefined: cannot be told. */
  answerRecorded(question: OwnerQuestion, request: string): boolean | undefined;
}

/** A browser request that did not come to a finished turn. `refused`: nothing took its message, so no transcript is needed to say so. */
export interface UnfinishedRequest { id: string; refused: boolean }

/** A question as the app shows it, wherever it was put to the owner. */
export interface OwnerQuestionView {
  id: number;
  /** The conversation it was asked in, by session key. */
  conversation: string;
  question: string;
  /** The title of the task it is asked for. */
  task?: string;
  options: QuestionOption[];
  recommended?: number;
  state: QuestionState;
  picked?: number[];
  answeredOn?: string;
}

/** `line`: the pick in the task's words; `label`: in the owner's. */
interface TaskChoice { /** Whose task it is, by session key. */ conversation: string; task: string; label: string; line: string; pick: () => void }

interface AskInput {
  question?: string;
  choices?: Choices;
  /** The task it is asked for: the question is the task's own, and so are the options if it gave any. */
  task?: string;
}

/** `own`: the task's question as kept, when it gave options or was put to the owner before. */
interface Asked { question: string; choices: Choices; task?: TaskQuestion; own?: OwnerQuestion }

type AskResult = { ok: true; note?: string } | { ok: false; error: string };

/** How a task's question ended, short of a pick. */
type TaskQuestionEnd = "typed" | WithdrawReason;

/** The questions the app is told of besides the open ones: enough that a page that was away finds how those it shows ended. */
const RECENT_SHOWN = 20;

/** Providers date a message to the second. */
const CLOCK_GRAIN_MS = 1_000;

/**
 * The owner's conversation as the web UI and the app show it: everything said
 * in it, whichever chat it went to. A question routed there is under the
 * doorbell's name, and its answers come in under the web channel's.
 */
const inApp = (channel: string): boolean => channel === DOORBELL_CHANNEL_NAME || channel === "web";

/**
 * Questions with options: put to the owner in their chat, and settled by what
 * they send back. Only the question shown last in a chat takes a digit there,
 * and only while it is open: the owner answers what they see at the bottom, so
 * a digit meant for a question since withdrawn, or sent twice, must not land
 * on an older one. A conversation's questions go out one at a time, so the one
 * recorded as shown last is the one the owner sees last.
 */
export class OwnerQuestions {
  /** Per conversation, the question going out, or the last that did. */
  private readonly sending = new Map<string, Promise<AskResult>>();

  private readonly store: OwnerQuestionStore;
  private listener: ((view: OwnerQuestionView) => void) | undefined;
  private readonly changed = new Set<number>();

  constructor(private readonly deps: OwnerQuestionsDeps) {
    this.store = deps.openStore((id) => {
      if (this.changed.size === 0) queueMicrotask(() => this.tellChanged());
      this.changed.add(id);
    });
  }

  /** Told of each question put to the owner, and of each change to one, once it is written. */
  onChange(listener: (view: OwnerQuestionView) => void): void { this.listener = listener; }

  private tellChanged(): void {
    const ids = [...this.changed];
    this.changed.clear();
    try {
      for (const view of this.views(ids)) this.listener?.(view);
    } catch (err) { log.warn({ err }, "Could not tell the app of a question that changed; it finds out when it next reads"); }
  }

  /** Those of `ids` that were put to the owner; without `ids`, the open ones and the latest. Throws when they cannot be read. */
  views(ids?: readonly number[]): OwnerQuestionView[] {
    const questions = ids ? ids.flatMap((id) => this.store.get(id) ?? []) : this.store.shown(RECENT_SHOWN);
    return questions.filter((q) => q.shown).map((q) => this.view(q));
  }

  private view(q: OwnerQuestion): OwnerQuestionView {
    const task = q.task && this.deps.taskTitle(q.task.id);
    return {
      id: q.id, conversation: q.conversation, question: q.question, ...(task ? { task } : {}),
      options: q.choices.options, ...(q.choices.recommended !== undefined ? { recommended: q.choices.recommended } : {}),
      state: q.state, ...(q.picked ? { picked: q.picked } : {}), ...(q.answeredOn ? { answeredOn: q.answeredOn } : {}),
    };
  }

  /** ask_owner. Resolves once the question is sent, never waiting for the answer. */
  ask(conversation: string, input: AskInput): Promise<AskResult> {
    const before = this.sending.get(conversation) ?? Promise.resolve();
    const asked = before.then(() => this.askNow(conversation, input));
    this.sending.set(conversation, asked);
    return asked;
  }

  /** Never rejects, and always ends, since the next question waits on it: each channel gives up on a send by itself (imsg's request timeout, grammY's client timeout). */
  private async askNow(conversation: string, input: AskInput): Promise<AskResult> {
    let draft: { id: number; text: string } | { error: string };
    try { draft = this.draft(conversation, input); } catch (err) {
      log.warn({ err }, "Could not record a question for the owner");
      return { ok: false, error: "the question could not be saved. Try again." };
    }
    return "error" in draft ? { ok: false, error: draft.error } : this.show(draft.id, conversation, draft.text);
  }

  /** What is asked, for whom. For a task, its own question: the answer is passed on as the answer to that. */
  private wording(conversation: string, input: AskInput): Asked | { error: string } {
    if (input.task === undefined) {
      const question = input.question?.trim();
      return question && input.choices ? { question, choices: input.choices } : { error: "give `question` and `options`." };
    }
    const task = this.deps.taskQuestion(input.task, conversation);
    if (!task) return { error: `${input.task} is no sub-session of yours that waits on a question. Leave \`task\` out to ask for yourself.` };
    const own = this.store.ofTask(task.id, task.askedAt);
    if (input.question !== undefined || (own && input.choices)) {
      return { error: `the sub-session's question goes to the owner as it asked it: leave out \`question\`${own ? ", `options` and `recommended`" : ""}. To put it another way, ask it as a question of your own, without \`task\`.` };
    }
    const choices = own?.choices ?? input.choices;
    return choices ? { question: own?.question ?? task.text, choices, task, ...(own ? { own } : {}) } : { error: "the sub-session asked with no options: give `options`." };
  }

  /** The question as recorded and as the owner will read it, or why it is refused. */
  private draft(conversation: string, input: AskInput): { id: number; text: string } | { error: string } {
    const asked = this.wording(conversation, input);
    if ("error" in asked) return asked;
    const { question, choices, task, own } = asked;
    const text = questionForOwner(ownerT("questions"), question, choices, task?.title);
    const { mediaPaths, stickerIds } = extractAttachments(text, UNSEEN);
    if (mediaPaths.length + stickerIds.length > 0) return { error: "a question holds no files. Send the file first (send_message), then ask." };
    const outgoing = prepareToolText(text);
    if (outgoing.kind !== "send" || outgoing.scaffoldCut) return { error: "the question holds a line of harness framing. Write only what the owner should read." };
    // The task's own question, not put to the owner yet: it stays the one question.
    if (own?.state === "open" && !own.shown) return { id: own.id, text };
    const { id } = this.store.open({ conversation, question, choices, ...(task ? { task: { id: task.id, askedAt: task.askedAt } } : {}) });
    return { id, text };
  }

  private async show(id: number, conversation: string, text: string): Promise<AskResult> {
    try {
      const options = {
        question: id,
        // Before the send: an answer can arrive while the provider still holds the call. Refused when it was withdrawn meanwhile.
        onTarget: (channel: string, chatId: string) => this.store.showing(id, channel, chatId),
      };
      // A project asks on its own page and in no chat.
      const sent = isSpaceSessionKey(conversation)
        ? await this.deps.send.postToFeed(conversation, text, options)
        : await this.deps.send.sendToSession("owner", text, conversation, { plainText: true, ...options });
      if (!sent.ok) return this.unsent(id, sent.error);
      try { this.store.sent(id, sent.messageIds ?? []); } catch (err) {
        log.warn({ err, id }, "A question reached the owner but could not be marked as sent; a reply threaded onto it will not count as a pick, and a restart voids it");
      }
      return { ok: true, ...(sent.note ? { note: sent.note } : {}) };
    } catch (err) {
      return this.unsent(id, `it may not have reached the owner (${errorMessage(err)}).`);
    }
  }

  /** The send failed: the question is void, unless the owner picked an option meanwhile and so did see it. */
  private unsent(id: number, error: string): AskResult {
    try {
      this.store.withdraw(id, "unsent");
      if (this.store.get(id)?.state === "picked") return { ok: true };
    } catch (err) { log.warn({ err, id }, "Could not withdraw a question for the owner"); }
    return { ok: false, error };
  }

  /**
   * A message of the owner's in their private chat, on its way into the inbox:
   * settles the question it answers and returns the message to accept, which
   * is a harness line when it picked an option. Runs in the inbox row's
   * transaction, so an answer stands exactly when its message is kept. Never
   * throws: a question that cannot be read must not hold up the message.
   */
  receive(channelName: string, message: IncomingMessage, conversation: string): IncomingMessage {
    if (message.isGroup || message.isReaction) return message;
    try {
      const shown = this.store.lastShown(conversation);
      const app = inApp(channelName);
      const isHere = ({ shown: at }: OwnerQuestion): boolean => app
        || (at !== undefined && at.channel === channelName && matchesChannelBinding(channelName, message.chatId, at.chatId));
      const here = shown.find(isHere);
      const index = here && this.pickOf(here, message, channelName);
      // A browser message is in no inbox: a start checks that it arrived.
      const request = channelName === "web" ? message.id : undefined;
      const picked = here && index !== undefined ? this.settle(here, index, message, channelName, request) : undefined;
      if (picked) return picked;
      // Words from any of their chats answer what the app shows: it is the same conversation. Another chat's question stays open.
      const last = shown.find((q) => isHere(q) || (q.shown !== undefined && inApp(q.shown.channel)));
      if (last?.state === "open" && this.cameAfter(last, message)) this.store.typed(last.id, channelName, request);
    } catch (err) {
      log.warn({ err, channel: channelName }, "Could not check a message against the questions put to the owner; it goes on as written");
    }
    return message;
  }

  /** The message as the pick of `question`'s option `index`; undefined when something settled it first. */
  private settle(question: OwnerQuestion, index: number, message: IncomingMessage, channelName: string, request?: string): IncomingMessage | undefined {
    if (!this.store.pick(question.id, index, channelName, request)) return undefined;
    log.info({ id: question.id, option: index + 1, channel: channelName }, "The owner picked an option");
    const picked = pickedAnswer(question.id, question.question, question.choices, index);
    return { ...message, text: pickedLine(picked, question.task && { id: question.task.id, tool: scopeTools(question.conversation).message }), picked };
  }

  /**
   * The owner chose option `index` of a question of `conversation` in the app,
   * by `message`: returned as the pick. Undefined when the question is over;
   * whatever settled it first stands. Throws when it cannot be read or written.
   */
  choose(id: number, index: number, message: IncomingMessage, conversation: string): IncomingMessage | undefined {
    const question = this.store.get(id);
    if (question?.state !== "open" || !question.shown || question.conversation !== conversation) return undefined;
    if (!question.choices.options[index] || this.taskMovedOn(question)) return undefined;
    return this.settle(question, index, message, "web", message.id);
  }

  /**
   * The question the task asked at `askedAt`, for the task's own page: put to
   * the owner or not, while it takes an answer, or is picked and the task still
   * waits to be told. `asksOwner`: they were asked, and have not answered.
   */
  onTaskPage(id: string, askedAt: number): { view: OwnerQuestionView; asksOwner: boolean } | undefined {
    try {
      const question = this.store.ofTask(id, askedAt);
      if (question?.state !== "open" && question?.state !== "picked") return undefined;
      return { view: this.view(question), asksOwner: question.state === "open" && question.shown !== undefined };
    } catch (err) {
      log.warn({ err, id }, "Could not read the options of a sub-session's question");
      return undefined;
    }
  }

  /**
   * The owner chose option `index` on the page of the task that asks: what to
   * tell that task, with `pick` for the write that does (it throws when the
   * pick does not stand, so neither is kept without the other). `over`: the
   * question was settled before. `shows`: may the page show this
   * conversation's tasks? Throws when it cannot be read.
   */
  choiceForTask(id: number, index: number, shows: (conversation: string) => boolean): TaskChoice | "unknown" | "no_option" | "over" {
    const question = this.store.get(id);
    if (!question?.task || !shows(question.conversation)) return "unknown";
    const option = question.choices.options[index];
    if (!option) return "no_option";
    if (question.state !== "open" || this.taskMovedOn(question)) return "over";
    return {
      conversation: question.conversation, task: question.task.id, label: option.label, line: pickedLine(pickedAnswer(id, question.question, question.choices, index)),
      pick: () => { if (!this.store.pick(id, index, "web")) throw new Error("the question was settled first"); },
    };
  }

  /** What the owner picked for the question the task asked at `askedAt`, in the words a task reads; undefined when they picked nothing. */
  pickForTask(id: string, askedAt: number): string | undefined {
    try {
      const question = this.store.ofTask(id, askedAt);
      const index = question?.state === "picked" ? question.picked?.[0] : undefined;
      return question && index !== undefined ? pickedLine(pickedAnswer(question.id, question.question, question.choices, index)) : undefined;
    } catch (err) {
      log.warn({ err, id }, "Could not read what the owner picked for a sub-session");
      return undefined;
    }
  }

  /** A task's question as it now stands, whether it was put to the owner or not. Throws when it cannot be read. */
  taskQuestionView(id: number): OwnerQuestionView | undefined {
    const question = this.store.get(id);
    return question && this.view(question);
  }

  /** Did this browser request pick an option? */
  pickedBy(request: string): boolean {
    try { return this.store.settledBy(request)?.state === "picked"; } catch { return false; }
  }

  /** This browser request was refused or failed: the question it settled is open again, if its message did not arrive. */
  notArrived(request: UnfinishedRequest): void {
    try {
      const question = this.store.settledBy(request.id);
      if (question && this.missing(question, request)) this.store.reopen(question.id);
    } catch (err) { log.warn({ err }, "Could not open a question again whose answer never arrived"); }
  }

  /** Only what is certain opens a question again: an answer sent twice is worse than one the owner sees they gave and says again. */
  private missing(question: OwnerQuestion, { id, refused }: UnfinishedRequest): boolean {
    const recorded = this.deps.answerRecorded(question, id);
    return recorded === false || (refused && recorded === undefined);
  }

  /**
   * At start: opens again what a request settled that the last run did not
   * finish, and whose message did not arrive. Returns the requests that had
   * picked an option, or were clicks cut off before they did: the options
   * being there is all there is to say about them.
   */
  reopenUnread(unfinished: ReadonlyArray<UnfinishedRequest & { click: boolean }>): string[] {
    try {
      const settled = this.store.settledByRequests();
      const settling = new Set(settled.map((q) => q.answeredRequest));
      const dropped = unfinished.filter(({ id, click }) => click && !settling.has(id)).map(({ id }) => id);
      for (const question of settled) {
        const request = unfinished.find(({ id }) => id === question.answeredRequest);
        if (request && this.missing(question, request)) {
          this.store.reopen(question.id);
          log.info({ id: question.id }, "A question is open again: the message that answered it never arrived");
          if (question.state === "picked") dropped.push(request.id);
        } else if (!request || this.deps.answerRecorded(question, request.id)) this.store.arrived(question.id);
      }
      return dropped;
    } catch (err) {
      log.warn({ err }, "Could not check whether the answers to the owner's questions arrived");
      return [];
    }
  }

  /** The task went on or answers to another conversation, and its question was not withdrawn with that: it is now. */
  private taskMovedOn({ id, task, conversation }: OwnerQuestion): boolean {
    if (!task || this.deps.taskQuestion(task.id, conversation)?.askedAt === task.askedAt) return false;
    this.store.withdraw(id, "ended");
    return true;
  }

  /** The option this message picks of `question`: its one digit and nothing else, on nothing but the question itself. */
  private pickOf(question: OwnerQuestion, message: IncomingMessage, channelName: string): number | undefined {
    if (question.state !== "open" || !this.cameAfter(question, message)) return undefined;
    if (message.voice || message.images?.length || message.documents?.length || message.attachmentCount) return undefined;
    // A threaded reply to anything else is about that, and one that cannot be told is left to the model.
    if (message.replyToId !== undefined && !question.messageIds?.includes(message.replyToId)) return undefined;
    // The web channel gives no raw text: what it adds leads the text, which is then no lone digit.
    const typed = message.rawText ?? (channelName === "web" ? message.text : "");
    const index = pickedIndex(typed, question.choices.options.length);
    return index === undefined || this.taskMovedOn(question) ? undefined : index;
  }

  /** Written once the question was on its way, not one that was waiting to be delivered. */
  private cameAfter(question: OwnerQuestion, message: IncomingMessage): boolean {
    return question.shown !== undefined && message.timestamp + CLOCK_GRAIN_MS >= question.shown.at;
  }

  /** task_ask with options, in the transaction that makes the task wait. A question that cannot be kept is still asked, in words. */
  taskAsked(conversation: string, id: string, askedAt: number, question: string, choices: Choices): void {
    try { this.store.open({ conversation, task: { id, askedAt }, question, choices }); } catch (err) {
      log.warn({ err, id }, "Could not keep the options of a sub-session's question");
    }
  }

  /** The task no longer waits on the question it asked at `askedAt`. */
  taskWentOn(id: string, askedAt: number, how: TaskQuestionEnd): void {
    try {
      const question = this.store.ofTask(id, askedAt);
      if (question?.state !== "open") return;
      if (how === "typed") this.store.typed(question.id);
      else this.store.withdraw(question.id, how);
    } catch (err) {
      log.warn({ err, id }, "Could not withdraw a sub-session's question");
    }
  }

  /** Were options kept with the question the task asked at `askedAt`? Then ask_owner can put it as it stands. */
  taskHasOptions(id: string, askedAt: number): boolean {
    try { return this.store.ofTask(id, askedAt) !== undefined; } catch { return false; }
  }

  /**
   * The task answers to another conversation from now on (task_move), in the
   * write that moves it: the question it asked at `askedAt` is over where it
   * was, shown or not, and open again under `to`, not shown yet, for that
   * conversation to put and the task's page to take. Returns how it stood
   * before; `picked`: the owner chose, and the task still waits for that
   * answer. Throws when it cannot be read or written.
   */
  taskMoved(id: string, askedAt: number, to: string): QuestionState | undefined {
    const question = this.store.ofTask(id, askedAt);
    if (question?.state === "open") this.store.open({ ...question, conversation: to });
    return question?.state;
  }

  /** At start, before any channel ingests: no digit may pick an option of a question the last run did not get to send. */
  dropUnconfirmed(): void {
    try { this.store.dropUnconfirmed(); } catch (err) { log.warn({ err }, "Could not check the questions the last run was sending"); }
  }

  /** At start: withdraw what a crash left open for a task that no longer waits on it. */
  withdrawEnded(): void {
    try {
      for (const question of this.store.openForTasks()) this.taskMovedOn(question);
    } catch (err) {
      log.warn({ err }, "Could not check the questions left open for sub-sessions");
    }
  }
}

/** `task`: a sub-session's record, undefined for none; throws when the table cannot be read. */
export function createOwnerQuestions(send: OwnerQuestionsDeps["send"], task: (id: string) => SubsessionRecord | undefined, sessions: Pick<SessionStore, "get">): OwnerQuestions {
  return new OwnerQuestions({
    openStore: (changed) => new OwnerQuestionStore(config.dbPath, Date.now, changed),
    taskTitle: (id) => task(id)?.title,
    answerRecorded: (question, request) => answerRecorded(sessions, question, request),
    send,
    taskQuestion: (id, conversation) => {
      const record = task(id);
      if (record?.status !== "waiting" || !record.askViaMain || (conversation !== undefined && record.parentKey !== conversation)) return undefined;
      return { id, askedAt: record.askViaMain.at, title: record.title, text: record.askViaMain.text };
    },
  } satisfies AllDeps<OwnerQuestionsDeps>);
}
