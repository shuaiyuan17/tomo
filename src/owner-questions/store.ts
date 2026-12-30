import { sharedTomoDb, type TomoDb } from "../db/index.js";
import type { Choices, QuestionOption } from "./options.js";

/** Settled questions kept; past it the oldest go. */
const SETTLED_KEEP = 1_000;

/**
 * Where a question stands. `picked`: an option was chosen; `typed`: the owner
 * wrote something else; `withdrawn`: it needs no answer any more.
 */
export type QuestionState = "open" | "picked" | "typed" | "withdrawn";
/** Why a question was withdrawn: its asker asked another, Tomo answered the task itself, the task went on, ended or moved to another conversation, or it never went out. */
export type WithdrawReason = "replaced" | "tomo_answered" | "ended" | "unsent";

export interface OwnerQuestion {
  id: number;
  /** The conversation that puts it to the owner, by session key. */
  conversation: string;
  /** The task it is asked for, and the time of the task_ask it belongs to. Absent: the conversation's own. */
  task?: { id: string; askedAt: number };
  question: string;
  choices: Choices;
  /** Where the owner was shown it, and when that send began. Absent: not shown yet. */
  shown?: { channel: string; chatId: string; at: number };
  /** The provider's ids of that message. Absent until the send is known to have gone out: only then was it certainly shown. */
  messageIds?: string[];
  state: QuestionState;
  /** Indexes into the options, once picked. */
  picked?: number[];
  /** The channel the answer came in on. */
  answeredOn?: string;
  /** The browser request that settled it, until a start has seen that its message arrived. */
  answeredRequest?: string;
}

interface Row {
  id: number;
  conversation: string;
  task: string | null;
  task_asked_at: number | null;
  question: string;
  options: string;
  recommended: number | null;
  shown_channel: string | null;
  shown_chat: string | null;
  shown_at: number | null;
  message_ids: string | null;
  state: string;
  picked: string | null;
  answered_on: string | null;
  answered_request: string | null;
}

const COLUMNS = "id, conversation, task, task_asked_at, question, options, recommended, shown_channel, shown_chat, shown_at, message_ids, state, picked, answered_on, answered_request";

function read(row: Row): OwnerQuestion {
  return {
    id: row.id,
    conversation: row.conversation,
    ...(row.task !== null && row.task_asked_at !== null ? { task: { id: row.task, askedAt: row.task_asked_at } } : {}),
    question: row.question,
    choices: { options: JSON.parse(row.options) as QuestionOption[], ...(row.recommended !== null ? { recommended: row.recommended } : {}) },
    ...(row.shown_channel !== null && row.shown_chat !== null && row.shown_at !== null ? { shown: { channel: row.shown_channel, chatId: row.shown_chat, at: row.shown_at } } : {}),
    ...(row.message_ids !== null ? { messageIds: JSON.parse(row.message_ids) as string[] } : {}),
    state: row.state as QuestionState,
    ...(row.picked !== null ? { picked: JSON.parse(row.picked) as number[] } : {}),
    ...(row.answered_on !== null ? { answeredOn: row.answered_on } : {}),
    ...(row.answered_request !== null ? { answeredRequest: row.answered_request } : {}),
  };
}

/**
 * Questions put to the owner with options (`owner_questions` in tomo.db). An
 * asker (a task, or a conversation for itself) has at most one open: opening
 * one withdraws the one before. Only an open question is settled, once: every
 * settling write says whether it was the one that did it. Writes join the
 * caller's transaction. Every method throws when the database cannot be used.
 */
export class OwnerQuestionStore {
  /** `changed`: told of each question a write was for, inside the caller's transaction: read it once that is over. */
  constructor(private readonly dbPath: string, private readonly now: () => number = Date.now, private readonly changed: (id: number) => void = () => {}) {}

  private get db(): TomoDb { return sharedTomoDb(this.dbPath); }

  open(input: Pick<OwnerQuestion, "conversation" | "task" | "question" | "choices">): OwnerQuestion {
    return this.db.transaction(() => {
      const { conversation, task, question, choices } = input;
      const before = this.openOf(input);
      if (before !== undefined) this.withdraw(before, "replaced");
      this.db.run(
        "INSERT INTO owner_questions (conversation, task, task_asked_at, asked_at, question, options, recommended, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'open')",
        conversation, task?.id ?? null, task?.askedAt ?? null, this.now(), question, JSON.stringify(choices.options), choices.recommended ?? null,
      );
      const id = this.db.get<{ id: number }>("SELECT last_insert_rowid() AS id")!.id;
      this.db.run("DELETE FROM owner_questions WHERE state != 'open' AND id <= (SELECT id FROM owner_questions WHERE state != 'open' ORDER BY id DESC LIMIT 1 OFFSET ?)", SETTLED_KEEP);
      return this.get(id)!;
    });
  }

  /** The asker's open question. */
  private openOf({ conversation, task }: Pick<OwnerQuestion, "conversation" | "task">): number | undefined {
    return this.db.get<{ id: number }>("SELECT id FROM owner_questions WHERE state = 'open' AND COALESCE(task, conversation) = ?", task?.id ?? conversation)?.id;
  }

  get(id: number): OwnerQuestion | undefined {
    const row = this.db.get<Row>(`SELECT ${COLUMNS} FROM owner_questions WHERE id = ?`, id);
    return row && read(row);
  }

  /** The newest question of this task_ask, open or settled. */
  ofTask(id: string, askedAt: number): OwnerQuestion | undefined {
    const row = this.db.get<Row>(`SELECT ${COLUMNS} FROM owner_questions WHERE task = ? AND task_asked_at = ? ORDER BY id DESC LIMIT 1`, id, askedAt);
    return row && read(row);
  }

  openForTasks(): OwnerQuestion[] {
    return this.db.all<Row>(`SELECT ${COLUMNS} FROM owner_questions WHERE state = 'open' AND task IS NOT NULL ORDER BY id`).map(read);
  }

  /** The question this conversation showed last in each place it shows them, settled or not; the newest first. */
  lastShown(conversation: string): OwnerQuestion[] {
    return this.db.all<Row>(
      `SELECT ${COLUMNS} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY shown_channel, shown_chat ORDER BY shown_at DESC, id DESC) AS nth
        FROM owner_questions WHERE conversation = ? AND shown_at IS NOT NULL) WHERE nth = 1 ORDER BY shown_at DESC, id DESC`,
      conversation,
    ).map(read);
  }

  /** The questions put to the owner, open or among the last `limit`; the oldest first. */
  shown(limit: number): OwnerQuestion[] {
    return this.db.all<Row>(
      `SELECT ${COLUMNS} FROM owner_questions WHERE shown_at IS NOT NULL AND (state = 'open' OR id IN (SELECT id FROM owner_questions WHERE shown_at IS NOT NULL ORDER BY id DESC LIMIT ?)) ORDER BY id`, limit,
    ).map(read);
  }

  /** The question this browser request settled. */
  settledBy(request: string): OwnerQuestion | undefined {
    const row = this.db.get<Row>(`SELECT ${COLUMNS} FROM owner_questions WHERE answered_request = ?`, request);
    return row && read(row);
  }

  /** Settled by a browser request no start has checked yet. */
  settledByRequests(): OwnerQuestion[] {
    return this.db.all<Row>(`SELECT ${COLUMNS} FROM owner_questions WHERE answered_request IS NOT NULL ORDER BY id`).map(read);
  }

  /** The request that settled it is known to have arrived. */
  arrived(id: number): void {
    this.db.run("UPDATE owner_questions SET answered_request = NULL WHERE id = ?", id);
  }

  /**
   * The message that settled it never arrived: it is open again, or void when
   * its asker asked another since. It was answered, so it was shown, whatever
   * its send was known to have done.
   */
  reopen(id: number): void {
    this.db.transaction(() => {
      const question = this.get(id);
      if (question?.answeredRequest === undefined) return;
      const replaced = this.openOf(question) !== undefined;
      this.db.run(
        "UPDATE owner_questions SET state = ?, withdrawn = ?, settled_at = ?, picked = NULL, answered_on = NULL, answered_request = NULL, message_ids = COALESCE(message_ids, '[]') WHERE id = ?",
        replaced ? "withdrawn" : "open", replaced ? "replaced" : null, replaced ? this.now() : null, id,
      );
      this.changed(id);
    });
  }

  /** About to be sent there, or, sent before, to be shown there instead. False: it is over, and must not go out. */
  showing(id: number, channel: string, chatId: string): boolean {
    return this.did(id, this.db.run("UPDATE owner_questions SET shown_channel = ?, shown_chat = ?, shown_at = ?, message_ids = iif(message_ids IS NULL, NULL, '[]') WHERE id = ? AND state = 'open'", channel, chatId, this.now(), id));
  }

  /** The send went out, as these provider messages (none known: an empty list). */
  sent(id: number, messageIds: readonly string[]): void {
    this.db.run("UPDATE owner_questions SET message_ids = ? WHERE id = ?", JSON.stringify(messageIds), id);
  }

  /** Whatever a process that is gone was about to send, and may not have: a conversation's own question is void, a task's counts as not shown yet. */
  dropUnconfirmed(): void {
    this.db.transaction(() => {
      this.db.run("UPDATE owner_questions SET state = 'withdrawn', withdrawn = 'unsent', settled_at = ? WHERE state = 'open' AND task IS NULL AND message_ids IS NULL", this.now());
      this.db.run("UPDATE owner_questions SET shown_channel = NULL, shown_chat = NULL, shown_at = NULL WHERE state = 'open' AND task IS NOT NULL AND message_ids IS NULL");
    });
  }

  private did(id: number, changes: number): boolean {
    if (changes > 0) this.changed(id);
    return changes > 0;
  }

  /** `request`: the browser request that carries the answer. */
  pick(id: number, index: number, channel: string, request?: string): boolean {
    return this.did(id, this.db.run("UPDATE owner_questions SET state = 'picked', picked = ?, answered_on = ?, answered_request = ?, settled_at = ? WHERE id = ? AND state = 'open'", JSON.stringify([index]), channel, request ?? null, this.now(), id));
  }

  typed(id: number, channel?: string, request?: string): boolean {
    return this.did(id, this.db.run("UPDATE owner_questions SET state = 'typed', answered_on = ?, answered_request = ?, settled_at = ? WHERE id = ? AND state = 'open'", channel ?? null, request ?? null, this.now(), id));
  }

  withdraw(id: number, reason: WithdrawReason): boolean {
    return this.did(id, this.db.run("UPDATE owner_questions SET state = 'withdrawn', withdrawn = ?, settled_at = ? WHERE id = ? AND state = 'open'", reason, this.now(), id));
  }
}
