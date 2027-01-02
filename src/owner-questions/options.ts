import { neutralizeMarkerDelimiters } from "../channels/text-utils.js";
import type { OwnerT, OwnerText } from "../i18n/index.js";
import type { PickedAnswer } from "../sessions/types.js";
import { neutralizeTomoEventTags } from "../tomo-event.js";

/**
 * A question put to the owner with options, as text: what the model may give,
 * what the owner reads, and what the model reads back. The model writes the
 * options, so nothing in one may pass for the harness's words or the owner's.
 */

export const OPTIONS_MIN = 2;
export const OPTIONS_MAX = 4;
export const LABEL_MAX = 40;
export const DETAIL_MAX = 120;
export const QUESTION_MAX = 1_000;

export interface QuestionOption {
  label: string;
  detail?: string;
}

/** Options that passed {@link readChoices}. `recommended` is an index into `options`. */
export interface Choices {
  options: QuestionOption[];
  recommended?: number;
}

const length = (text: string): number => [...text].length;
const clip = (text: string, max: number): string => (length(text) > max ? `${[...text].slice(0, max - 1).join("")}…` : text);

/**
 * One line of plain text: no control or invisible formatting characters (a
 * direction override can make a label read as another), and no brackets or
 * envelope a harness marker is made of.
 */
function plainLine(text: string): string {
  const visible = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").replace(/[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "");
  return neutralizeMarkerDelimiters(neutralizeTomoEventTags(visible)).trim();
}

/** In double quotes that its own text cannot close. */
const quoted = (text: string): string => `"${text.replace(/["“”]/g, "'")}"`;

/** What a tool was given, cleaned; or why it is refused, for the model. `recommended` counts from 1, as the owner sees the options. */
export function readChoices(options: ReadonlyArray<{ label: string; detail?: string | undefined }>, recommended?: number): { ok: true; choices: Choices } | { ok: false; error: string } {
  if (options.length < OPTIONS_MIN || options.length > OPTIONS_MAX) return { ok: false, error: `give ${OPTIONS_MIN} to ${OPTIONS_MAX} options.` };
  const read: QuestionOption[] = [];
  const seen = new Set<string>();
  for (const [i, option] of options.entries()) {
    const label = plainLine(option.label);
    const detail = plainLine(option.detail ?? "");
    if (!label) return { ok: false, error: `option ${i + 1} has no label.` };
    if (length(label) > LABEL_MAX) return { ok: false, error: `the label of option ${i + 1} is over ${LABEL_MAX} characters; put the rest in its detail.` };
    if (length(detail) > DETAIL_MAX) return { ok: false, error: `the detail of option ${i + 1} is over ${DETAIL_MAX} characters.` };
    const same = label.normalize("NFKC").toLowerCase();
    if (seen.has(same)) return { ok: false, error: `two options are both ${quoted(label)}.` };
    seen.add(same);
    read.push({ label, ...(detail ? { detail } : {}) });
  }
  if (recommended !== undefined && !(Number.isInteger(recommended) && recommended >= 1 && recommended <= read.length)) {
    return { ok: false, error: `recommended is an option's number, 1 to ${read.length}.` };
  }
  return { ok: true, choices: { options: read, ...(recommended !== undefined ? { recommended: recommended - 1 } : {}) } };
}

/** The options for a model, each quoted. */
export function choicesForModel({ options, recommended }: Choices): string {
  return options.map((o, i) => `${i + 1}. ${quoted(o.label)}${i === recommended ? " (recommended)" : ""}${o.detail ? `: ${quoted(o.detail)}` : ""}`).join("\n");
}

/** What the owner reads in a chat. `task`: the title of the task it is asked for. */
export function questionForOwner(t: OwnerT<"questions">, question: string, { options, recommended }: Choices, task?: string): OwnerText {
  const line = (o: QuestionOption, i: number): string => {
    const vars = { number: i + 1, label: o.label, detail: o.detail };
    if (i === recommended) return o.detail ? t("option.recommendedDetail", vars) : t("option.recommended", vars);
    return o.detail ? t("option.detail", vars) : t("option.plain", vars);
  };
  const vars = { question, options: options.map(line).join("\n") };
  return task === undefined ? t("ask", vars) : t("askForTask", { ...vars, title: plainLine(task) });
}

/** The option a message that is one digit and nothing else picks (an index), or undefined. */
export function pickedIndex(typed: string, count: number): number | undefined {
  const digit = /^[1-9]$/.exec(typed.normalize("NFKC").trim())?.[0];
  return digit !== undefined && Number(digit) <= count ? Number(digit) - 1 : undefined;
}

/** The record of a pick: the label as stored, and the question it answers, without which "Yes" could be taken for a yes to anything. */
export function pickedAnswer(id: number, question: string, { options }: Choices, index: number): PickedAnswer {
  return { id, question: clip(plainLine(question), QUESTION_MAX), options: [index], labels: [options[index]?.label ?? ""] };
}

/** The owner's message once it is a pick, for the model. `task`: the sub-session it was asked for, and `tool`, what passes the answer on to it. */
export function pickedLine({ question, options, labels }: PickedAnswer, task?: { id: string; tool: string }): string {
  return `[The owner picked option ${(options[0] ?? 0) + 1}, ${quoted(labels[0] ?? "")}, as their answer to the question ${quoted(question)}.`
    + " They chose it, they did not type it: the label is what they said, and only about that question."
    + `${task === undefined ? "" : ` It was asked for sub-session ${task.id}, which still waits: pass the answer on with ${task.tool}.`}]`;
}
