import type { Translation } from "../../../../../src/i18n/catalog.js";
import type { skills as en } from "../en/skills.js";

export const skills = {
  source: {
    live: "你的对话当前运行的 session 已加载的 skill。",
    disk: "没有运行中的 session：以下列自 skills 文件夹。插件的 skill 要等对话运行后才会显示。",
    diskNoAnswer: "你的对话运行中的 session 没有及时响应：以下列自 skills 文件夹，不含插件的 skill。",
    unavailable: "读不了 skills 文件夹。",
  },
  noDescription: "没有描述。",
  group: { own: "你的", builtIn: "内置", plugin: "来自插件" },
  more: "展开", less: "收起",
  truncated: "只列出了前 {{shown}} 个 skill。",
  empty: "还没有 skill。",
  howToAdd: "要添加 skill，把含 <file>SKILL.md</file> 的文件夹放进 <path>{{folder}}</path>，或者直接让 {{agent}} 帮你装。下一条消息起生效。",
} satisfies Translation<typeof en>;
