import type { Translation } from "../../catalog.js";
import type { permissions as en } from "../en/permissions.js";

export const permissions = {
  access: { read: "读取", write: "读写" },
  owner: "🔐 群“{{group}}”的权限请求 {{code}}：{{access}} {{path}}\nagent 给的理由：{{reason}}\n回复这条消息：ok 允许一次，always 总是允许，no 拒绝（{{minutes}} 分钟内有效）。",
  ownerAction: "🔐 群“{{group}}”的权限请求 {{code}}：{{summary}}{{excerpt}}\n回复这条消息：ok 允许，no 拒绝（{{minutes}} 分钟内有效）。",
  group: "🔐 {{what}}，等主人同意（{{code}}{{details}}）。主人回复这条消息：ok 允许一次，always 总是允许，no 拒绝（{{minutes}} 分钟内有效）。",
  groupAction: "🔐 {{what}}，等主人同意（{{code}}{{details}}）。主人回复这条消息：ok 允许，no 拒绝（{{minutes}} 分钟内有效）。",
  detailsOnWeb: "，详情见网页",
  kind: {
    read: "想读取文件", write: "想修改文件", memory: "想改记忆",
    spawnTask: "想开一个后台任务", task: "想操作后台任务", other: "想调用一个工具",
  },
  action: {
    spawnTask: "开一个后台任务：“{{title}}”",
    memoryWrite: "改记忆文件（{{tool}}）：{{path}}", memoryMove: "把记忆文件 {{from}} 移到 {{to}}",
  },
  unverified: "无法核实原权限请求的内容，已拒绝。",
  truncated: "（已截断，完整内容见网页）",
  allowedAction: "已允许（{{code}}）：{{summary}}。正在执行。",
  allowedOnce: "已允许一次（{{code}}）：这个群可以{{access}} {{path}}，限一个回合，仅限文件工具（不含 shell）。",
  allowedAlways: "已总是允许（{{code}}）：这个群可以{{access}} {{path}}。已作为 {{grant}} 存入它的沙箱配置；在私聊里发“revoke {{grant}}”可撤销。",
  denied: "已拒绝（{{code}}）。",
  groupAllowedOnce: "已允许一次（{{code}}）。",
  groupAllowedAction: "已允许（{{code}}），正在执行。",
  groupAllowedAlways: "已总是允许（{{code}}）。在私聊里发“revoke {{grant}}”可撤销。",
  revokeUnknown: "没有 id 为 {{grant}} 的“总是允许”，没有撤销任何内容。",
  revoked: "已撤销 {{grant}}：{{group}} 不能再访问 {{path}}。",
  revokeFailed: "无法撤销 {{grant}}：配置文件写入失败。",
  closedLate: "权限请求 {{code}} 已经结束（已回复或已过期），没有任何改动。",
  unanswerable: "权限请求 {{code}} 已关闭，什么都没做：这里收不到对它的回复，网页也打不开。",
  closed: "权限请求 {{code}} 已经结束，没有任何改动。",
  policyRefused: "config.json 改了，但里面的 groupPolicies 不能用，所有群继续用原来的设置：\n{{problems}}",
  policyNeedsRestart: "config.json 改了哪些群等同于你本人（preset \"owner\"）：{{groups}}。重启后才生效。在那之前，刚加上的群按没有任何设置的群处理，刚去掉的群仍有你的权限。",
  alwaysUnwritable: "无法为 {{code}} 保存“总是允许”：配置文件写入失败，或者这个群的设置放不下它。请求仍然有效，可以再回复一次，或者只允许一次。",
} satisfies Translation<typeof en>;
