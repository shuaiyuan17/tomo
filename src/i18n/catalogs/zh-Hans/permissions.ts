import type { Translation } from "../../catalog.js";
import type { permissions as en } from "../en/permissions.js";

export const permissions = {
  access: { read: "读取", write: "读写" },
  group: "🔐 权限请求：{{access}} {{path}}\n执行范围：本群。理由（agent 填写，未经核实）：{{reason}}\n主人请用“回复”回这条：“可”允许一次（仅限文件工具；shell 需要“永久”），“永久”总是允许，“不”拒绝。{{minutes}} 分钟后失效。",
  action: {
    spawnTask: "开一个后台任务：“{{title}}”",
    memoryWrite: "改记忆文件（{{tool}}）：{{path}}", memoryMove: "把记忆文件 {{from}} 移到 {{to}}",
  },
  scope: {
    owner: "执行范围：以你的身份创建任务（本地任务可读取私密记忆）。",
    group: "执行范围：本群仅限这一次写入，仍不能访问私密记忆或改动核心文件。",
  },
  cardAction: "🔐 权限请求：{{summary}}\n{{scope}}{{excerpt}}\n请在 web 卡片上查看完整内容并批准。可在这里回复“不”拒绝。{{minutes}} 分钟后失效。",
  cardRequired: "这里仅显示了部分内容。请在 web 卡片查看完整调用并批准。",
  unverified: "无法核实原权限请求的内容，已拒绝。",
  groupAction: "🔐 权限请求：{{summary}}\n{{scope}}{{excerpt}}\n主人请用“回复”回这条：“可”允许（只这一次），“不”拒绝。{{minutes}} 分钟后失效。",
  moreOnCard: "（后面省略了，完整内容在 web 卡片上）",
  allowedAction: "已允许（{{code}}）：{{summary}}。正在执行。",
  allowedOnce: "已允许一次（{{code}}）：这个群可以{{access}} {{path}}，限一个回合，仅限文件工具（不含 shell）。",
  allowedAlways: "已总是允许（{{code}}）：这个群可以{{access}} {{path}}。已作为 {{grant}} 存入它的沙箱配置；在私聊里发“revoke {{grant}}”可撤销。",
  denied: "已拒绝（{{code}}）。",
  revokeUnknown: "没有 id 为 {{grant}} 的“总是允许”，没有撤销任何内容。",
  revoked: "已撤销 {{grant}}：{{group}} 不能再访问 {{path}}。",
  revokeFailed: "无法撤销 {{grant}}：配置文件写入失败。",
  closedLate: "权限请求 {{code}} 已经结束（已回复或已过期），没有任何改动。",
  closed: "权限请求 {{code}} 已经结束，没有任何改动。",
  alwaysUnwritable: "无法为 {{code}} 保存“总是允许”：配置文件写入失败。请求仍然有效，可以再回复一次，或者只允许一次。",
} satisfies Translation<typeof en>;
