import { z } from "zod";
import { noteSendAttempt } from "../agent/send-attempts.js";
import { DETAIL_MAX, LABEL_MAX, OPTIONS_MAX, OPTIONS_MIN, QUESTION_MAX, readChoices } from "../owner-questions/options.js";
import type { RuntimeTool } from "../runtime/types.js";
import { scopeTools } from "../agent/subsessions/scope-tools.js";
import type { OwnerQuestions } from "../agent/owner-questions.js";
import type { CallerScope } from "./caller-scope.js";
import { defineTool, textResult } from "./define-tool.js";

export const ASK_OWNER_REFUSAL = "The owner is asked only from their own main conversation: a group has a part in this turn. Nothing was asked.";

/** `options` and `recommended`, for ask_owner and task_ask. Lengths are checked by `readChoices`, whose answer says what to change. */
export const choiceFields = {
  options: z.array(z.object({
    label: z.string().max(400).describe(`What the option is, at most ${LABEL_MAX} characters.`),
    detail: z.string().max(1_000).optional().describe(`What it means or sets off, at most ${DETAIL_MAX} characters.`),
  })).max(20).optional().describe(`${OPTIONS_MIN} to ${OPTIONS_MAX} options, one of which can be chosen. Plain text, no Markdown or links. No "other" option: any other answer can be typed.`),
  recommended: z.number().int().optional().describe("The number of the option you recommend, counting from 1."),
};

/** The owner's main conversation's; no group session has it, and a turn a group has a part in is refused. */
export function buildQuestionTools(scope: CallerScope): RuntimeTool[] {
  if (!scope.ownerSession) return [];
  return [askOwnerTool(scope.questions, scope.key, "in their chat, which they answer with a number or in their own words", () => !scope.turns.isOwnAudienceTurn(scope.key))];
}

/** A project's: asked on that project's page and nowhere else. Every turn of a project is the owner's alone. */
export function projectQuestionTool(questions: Pick<OwnerQuestions, "ask">, projectKey: string): RuntimeTool {
  return askOwnerTool(questions, projectKey, "on this project's page (their phone is told), where they pick one or answer in their own words", () => false);
}

/** `where`: how the owner of `key`'s conversation is asked and answers. `barred`: may the turn in flight not ask? */
function askOwnerTool(questions: Pick<OwnerQuestions, "ask">, key: string, where: string, barred: () => boolean): RuntimeTool {
  return defineTool(
    "ask_owner",
    [
      `Put a question with 2 to 4 options to the owner ${where}. Use it when you need them to choose; for an open question just write it.`,
      "",
      "It returns at once and does not wait: end the turn, and don't repeat the question or its options in your reply (NO_REPLY when nothing else needs saying). The answer comes as a message of the owner's: a line saying which option they picked, or what they wrote. Asking again replaces your last question.",
      "",
      `For a sub-session's question (task_ask), pass its id as \`task\`: the owner reads its question as it wrote it, under its title, and the question is withdrawn when the sub-session goes on without the answer. If it gave options, pass \`task\` alone; if not, add \`options\`. Pass the answer on with ${scopeTools(key).message}. To ask something else, or in other words, leave \`task\` out: that is a question of your own.`,
      "",
      "A pick is the owner's word on this question and nothing else. Where a tool asks for a `quote` of theirs, the whole label they picked is one; the question, a detail or another option is not.",
    ].join("\n"),
    {
      question: z.string().max(QUESTION_MAX).optional().describe("One question, without the options. Leave out with `task`."),
      ...choiceFields,
      task: z.string().optional().describe("The sub-session it is asked for, e.g. `s3`. It must be waiting on a question of its own."),
    },
    async ({ question, options, recommended, task }) => {
      if (barred()) return textResult(ASK_OWNER_REFUSAL, true);
      const read = options === undefined ? undefined : readChoices(options, recommended);
      if (read && !read.ok) return textResult(`ask_owner failed: ${read.error} Nothing was asked.`, true);
      noteSendAttempt(key);
      const result = await questions.ask(key, {
        ...(question?.trim() ? { question } : {}),
        ...(read ? { choices: read.choices } : {}),
        ...(task?.trim() ? { task: task.trim() } : {}),
      });
      if (!result.ok) return textResult(`ask_owner failed: ${result.error}`, true);
      return textResult(`Asked. End the turn; the answer comes as the owner's message.${result.note ? ` ${result.note}` : ""}`);
    },
    { alwaysLoad: true, searchHint: "ask owner question options choose decision poll" },
  );
}
