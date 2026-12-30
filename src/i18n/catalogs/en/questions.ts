/** A question put to the owner with options, as a chat shows it (src/owner-questions/). The question, labels and details are Tomo's words. */
export const questions = {
  ask: "{{question}}\n{{options}}\nReply with a number, or just say.",
  askForTask: "Task “{{title}}”:\n{{question}}\n{{options}}\nReply with a number, or just say.",
  option: {
    plain: "{{number}}. {{label}}",
    detail: "{{number}}. {{label}}: {{detail}}",
    recommended: "{{number}}. {{label}} (recommended)",
    recommendedDetail: "{{number}}. {{label}} (recommended): {{detail}}",
  },
} as const;
