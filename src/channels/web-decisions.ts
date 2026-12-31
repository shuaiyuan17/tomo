import type { OwnerQuestionView, UnfinishedRequest } from "../agent/owner-questions.js";
import type { WebDecision, WebDecisionAnswer } from "../web/decision-protocol.js";
import { WEB_CHAT_ID } from "../web/protocol.js";
import type { Channel, IncomingMessage } from "./types.js";

/** The owner's questions as the browser reaches them (agent/owner-questions.ts). */
export interface WebQuestionAccess {
  /** Those of `ids` that were put to the owner; without `ids`, the open ones and the latest. Throws when they cannot be read. */
  views(ids?: readonly number[]): OwnerQuestionView[];
  /** The pick and its message taken in one go. `over`: something settled the question first. Throws when it cannot be read or written. */
  choose(channel: Channel, message: IncomingMessage, id: number, option: number): "taken" | "over" | "refused";
  /** Did this request, a message of the owner's, pick an option? */
  pickedBy(requestId: string): boolean;
  /** The request was refused or failed: what it answered is open again, if its message certainly did not arrive. */
  notArrived(request: UnfinishedRequest): void;
  /** At start, with what the last run did not finish: opens again the questions whose answer never arrived. Returns the picks with nothing left to say about them. */
  reopenUnread(unfinished: ReadonlyArray<UnfinishedRequest & { click: boolean }>): string[];
  /** Told of each question put to the owner, and of each change to one. */
  onChange(listener: (view: OwnerQuestionView) => void): void;
}

/** The owner's message a click is; the question's own label stands in for what they said until the pick is worded (agent/owner-questions.ts). `space`: the key of the project it was asked in. */
export function choiceMessage({ requestId, client }: WebDecisionAnswer, label: string, space?: string): IncomingMessage {
  return { id: requestId, chatId: space ?? WEB_CHAT_ID, senderName: "Owner", text: label, timestamp: Date.now(), isGroup: false, ...(client ? { client } : {}) };
}

/** `sessionId`: the browser's id for its conversation. */
export function decisionView(view: OwnerQuestionView, sessionId: string): WebDecision {
  return {
    id: view.id, sessionId, question: view.question, ...(view.task !== undefined ? { task: { title: view.task } } : {}),
    options: view.options.map(({ label, detail }) => ({ label, ...(detail !== undefined ? { detail } : {}) })),
    ...(view.recommended !== undefined ? { recommended: view.recommended } : {}), state: view.state,
    ...(view.picked ? { picked: [...view.picked] } : {}), ...(view.answeredOn !== undefined ? { answeredOn: view.answeredOn } : {}),
  };
}
