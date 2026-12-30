import { z } from "zod";

/**
 * A question with options put to the owner (`ask_owner`), as the browser and
 * Tomo for iOS get it: on the message that asked it, in the bootstrap, in the
 * `decision` event and as the answer to a pick. Every text is plain: never
 * markup, never a link.
 */
export interface WebDecision {
  id: number;
  /** The conversation it was asked in (`WebSession.id`), whichever chat it was sent to. */
  sessionId: string;
  question: string;
  /** The task it is asked for. Absent: Tomo's own question. */
  task?: { title: string };
  /** 2 to 4, in the order asked. */
  options: WebDecisionOption[];
  /** Index into `options`. */
  recommended?: number;
  /**
   * `open`: takes an answer. `picked`: an option was chosen. `typed`: the owner
   * answered in words. `withdrawn`: it needs no answer any more. A question
   * whose answer never arrived goes back to `open`. A client shows a state it
   * does not know as `withdrawn`.
   */
  state: WebDecisionState;
  /** Set exactly with `picked`: indexes into `options` (one, for now). */
  picked?: number[];
  /** The channel the answer came in on (`web`, `imessage`, `telegram`): `picked` and `typed` only. */
  answeredOn?: string;
}
interface WebDecisionOption { label: string; detail?: string }
export const WEB_DECISION_STATES = ["open", "picked", "typed", "withdrawn"] as const;
type WebDecisionState = (typeof WEB_DECISION_STATES)[number];

/** On the owner's message that picked an option: the question as it was asked, and what was chosen. */
export interface WebPickedAnswer { /** `WebDecision.id`. */ id: number; question: string; options: number[]; labels: string[] }

/**
 * A pick (POST /api/v1/decisions/<id>/answer): which option, never its words.
 * `requestId`: new for each click; the same one again changes nothing.
 * `to: "task"`: picked on the page of the task that asks (`WebSubsessionDetail.decision`),
 * and told to that task, as a message written there is. Absent: told to the
 * conversation the question was put in.
 * `client`: set by the HTTP layer from `X-Tomo-Client` only.
 */
export const decisionAnswerSchema = z.object({ requestId: z.uuid(), option: z.number().int().min(0).max(99), to: z.literal("task").optional(), client: z.literal("ios").optional() }).strict();
export type WebDecisionAnswer = z.infer<typeof decisionAnswerSchema>;
/** The question as it stands now: with this pick, or with whatever settled it first. */
export interface WebDecisionResult { decision: WebDecision }

const decisionId = z.number().int().positive();
export const DECISION_RPCS = [
  /** The questions a history page shows. */
  z.object({ method: z.literal("decisions"), ids: z.array(decisionId).max(100) }).strict(),
  z.object({ method: z.literal("decision-answer"), epoch: z.uuid(), id: decisionId, input: decisionAnswerSchema }).strict(),
] as const;
