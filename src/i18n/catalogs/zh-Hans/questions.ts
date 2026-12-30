import type { Translation } from "../../catalog.js";
import type { questions as en } from "../en/questions.js";

export const questions = {
  ask: "{{question}}\n{{options}}\n回数字，或直接说。",
  askForTask: "任务「{{title}}」：\n{{question}}\n{{options}}\n回数字，或直接说。",
  option: {
    plain: "{{number}}. {{label}}",
    detail: "{{number}}. {{label}}：{{detail}}",
    recommended: "{{number}}. {{label}}（推荐）",
    recommendedDetail: "{{number}}. {{label}}（推荐）：{{detail}}",
  },
} satisfies Translation<typeof en>;
