/** The Study's Skills page: what skills Tomo has, read-only. */
export const skills = {
  source: {
    live: "The skills your conversation's live session has loaded.",
    disk: "No live session: listed from the skills folder. Plugin skills appear once a conversation is running.",
    diskNoAnswer: "Your conversation's live session did not answer in time: listed from the skills folder, without plugin skills.",
    unavailable: "The skills folder could not be read.",
  },
  noDescription: "No description.",
  group: { own: "Yours", builtIn: "Built in", plugin: "From plugin" },
  more: "More", less: "Less",
  truncated: "Only the first {{shown}} skills are listed.",
  empty: "No skills yet.",
  howToAdd: "To add a skill, put a folder with a <file>SKILL.md</file> in <path>{{folder}}</path>, or just ask {{agent}} to install it. Changes are picked up on the next message.",
} as const;
