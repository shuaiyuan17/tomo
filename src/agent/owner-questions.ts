import type { AllDeps } from "../all-deps.js";
import type { IncomingMessage } from "../channels/types.js";
import { config } from "../config.js";
import { errorMessage } from "../error-text.js";
import { ownerT } from "../i18n/index.js";
import { log } from "../logger.js";
import { pickedAnswer, pickedIndex, pickedLine, questionForOwner, type Choices } from "../owner-questions/options.js";
import { OwnerQuestionStore, type OwnerQuestion, type WithdrawReason } from "../owner-questions/store.js";
import { matchesChannelBinding } from "../sessions/keys.js";
import type { SubsessionRecord } from "./subsessions/types.js";
import { prepareToolText } from "./block-render.js";
import type { ProactiveSendService } from "./proactive-send.js";
import { extractAttachments } from "./text-utils.js";

/** The question a task waits on now. */
interface TaskQuestion { id: string; askedAt: number; title: string }

interface OwnerQuestionsDeps {
  store: OwnerQuestionStore;
  send: Pick<ProactiveSendService, "sendToSession">;
  /** What the task waits on, when it is a task of `conversation` (any, when absent) that waits on a question. Throws when the table cannot be read. */
  taskQuestion(id: string, conversation?: string): TaskQuestion | undefined;
}

interface AskInput {
  question?: string;
  choices?: Choices;
  /** The task it is asked for: what is left out is the task's own. */
  task?: string;
}

type AskResult = { ok: true; note?: string } | { ok: false; error: string };

/** How a task's question ended, short of a pick. */
type TaskQuestionEnd = "typed" | WithdrawReason;

/** How far back the last question shown in one chat is looked for among those shown in all. */
const SHOWN_REACH = 20;
/** Providers date a message to the second. */
const CLOCK_GRAIN_MS = 1_000;

/**
 * Questions with options: put to the owner in their chat, and settled by what
 * they send back. Only the question shown last in a chat takes a digit there,
 * and only while it is open: the owner answers what they see at the bottom, so
 * a digit meant for a question since withdrawn, or sent twice, must not land
 * on an older one.
 */
export class OwnerQuestions {
  constructor(private readonly deps: OwnerQuestionsDeps) {}

  private get store(): OwnerQuestionStore { return this.deps.store; }

  /** ask_owner. Resolves once the question is sent, never waiting for the answer. */
  async ask(conversation: string, input: AskInput): Promise<AskResult> {
    let draft: { id: number; text: string } | { error: string };
    try { draft = this.draft(conversation, input); } catch (err) {
      log.warn({ err }, "Could not record a question for the owner");
      return { ok: false, error: "the question could not be saved. Try again." };
    }
    return "error" in draft ? { ok: false, error: draft.error } : this.show(draft.id, conversation, draft.text);
  }

  /** The question as recorded and as the owner will read it, or why it is refused. */
  private draft(conversation: string, input: AskInput): { id: number; text: string } | { error: string } {
    const task = input.task === undefined ? undefined : this.deps.taskQuestion(input.task, conversation);
    if (input.task !== undefined && !task) return { error: `${input.task} is no sub-session of yours that waits on a question. Leave \`task\` out to ask for yourself.` };
    const own = task && this.store.ofTask(task.id, task.askedAt);
    const { question, choices } = { question: own?.question, choices: own?.choices, ...input };
    if (!question?.trim() || !choices) return { error: `give \`question\` and \`options\`${task ? ": the sub-session asked with no options of its own" : ""}.` };
    const text = questionForOwner(ownerT("questions"), question.trim(), choices, task?.title);
    const { mediaPaths, stickerIds } = extractAttachments(text, () => true);
    if (mediaPaths.length + stickerIds.length > 0) return { error: "a question holds no files. Send the file first (send_message), then ask." };
    const outgoing = prepareToolText(text);
    if (outgoing.kind !== "send" || outgoing.scaffoldCut) return { error: "the question holds a line of harness framing. Write only what the owner should read." };
    // The task's own question, not put to the owner yet: it stays the one question.
    if (own?.state === "open" && !own.shown && !input.question && !input.choices) return { id: own.id, text };
    const asked = this.store.open({ conversation, question: question.trim(), choices, ...(task ? { task: { id: task.id, askedAt: task.askedAt } } : {}) });
    return { id: asked.id, text };
  }

  private async show(id: number, conversation: string, text: string): Promise<AskResult> {
    try {
      const sent = await this.deps.send.sendToSession("owner", text, conversation, {
        plainText: true,
        // Before the send: an answer can arrive while the provider still holds the call.
        onTarget: (channel, chatId) => this.store.showing(id, channel, chatId),
      });
      if (!sent.ok) {
        this.end(id, "unsent");
        return sent;
      }
      try { this.store.sent(id, sent.messageIds ?? []); } catch (err) {
        log.warn({ err, id }, "A question reached the owner but could not be marked as sent; a digit will not count as a pick");
      }
      return { ok: true, ...(sent.note ? { note: sent.note } : {}) };
    } catch (err) {
      this.end(id, "unsent");
      return { ok: false, error: `it may not have reached the owner (${errorMessage(err)}).` };
    }
  }

  private end(id: number, reason: WithdrawReason): void {
    try { this.store.withdraw(id, reason); } catch (err) { log.warn({ err, id }, "Could not withdraw a question for the owner"); }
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
      const shown = this.store.lastShown(conversation, SHOWN_REACH);
      const here = shown.find((q) => q.shown?.channel === channelName && matchesChannelBinding(channelName, message.chatId, q.shown.chatId));
      const index = here && this.pickOf(here, message);
      if (here && index !== undefined && this.store.pick(here.id, index, channelName)) {
        log.info({ id: here.id, option: index + 1, channel: channelName }, "The owner picked an option");
        const picked = pickedAnswer(here.id, here.question, here.choices, index);
        return { ...message, text: pickedLine(picked, here.task?.id), picked };
      }
      const [last] = shown;
      if (last?.state === "open" && this.cameAfter(last, message)) this.store.typed(last.id, channelName);
    } catch (err) {
      log.warn({ err, channel: channelName }, "Could not check a message against the questions put to the owner; it goes on as written");
    }
    return message;
  }

  /** The option this message picks of `question`: its one digit and nothing else, on nothing but the question itself. */
  private pickOf(question: OwnerQuestion, message: IncomingMessage): number | undefined {
    if (question.state !== "open" || !question.messageIds || !this.cameAfter(question, message)) return undefined;
    if (message.voice || message.images?.length || message.documents?.length || message.attachmentCount) return undefined;
    // A threaded reply to anything else is about that, and one that cannot be told is left to the model.
    if (message.replyToId !== undefined && !question.messageIds.includes(message.replyToId)) return undefined;
    const index = pickedIndex(message.rawText ?? "", question.choices.options.length);
    if (index === undefined) return undefined;
    // The task went on, and the process died before the question was withdrawn.
    if (question.task && this.deps.taskQuestion(question.task.id)?.askedAt !== question.task.askedAt) {
      this.store.withdraw(question.id, "ended");
      return undefined;
    }
    return index;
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

  /** At start: withdraw what a crash left open for a task that no longer waits on it. */
  withdrawEnded(): void {
    try {
      for (const { id, task } of this.store.openForTasks()) {
        if (task && this.deps.taskQuestion(task.id)?.askedAt !== task.askedAt) this.store.withdraw(id, "ended");
      }
    } catch (err) {
      log.warn({ err }, "Could not check the questions left open for sub-sessions");
    }
  }
}

/** `task`: a sub-session's record, undefined for none; throws when the table cannot be read. */
export function createOwnerQuestions(send: OwnerQuestionsDeps["send"], task: (id: string) => SubsessionRecord | undefined): OwnerQuestions {
  return new OwnerQuestions({
    store: new OwnerQuestionStore(config.dbPath),
    send,
    taskQuestion: (id, conversation) => {
      const record = task(id);
      if (record?.status !== "waiting" || !record.askViaMain || (conversation !== undefined && record.parentKey !== conversation)) return undefined;
      return { id, askedAt: record.askViaMain.at, title: record.title };
    },
  } satisfies AllDeps<OwnerQuestionsDeps>);
}
