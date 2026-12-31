import type { Translation } from "../../../../../src/i18n/catalog.js";
import type { cost as en } from "../en/cost.js";

export const cost = {
  range: { label: "时间段", today: "今天", days_other: "{{count}} 天" },
  total: {
    turns_other: "{{turns}} 轮", nothing: "这段时间没有费用", cloudOnly: "只有云端任务，实付另算", notRecorded: "这一天没有记录",
    overcounted: "含多算的天数（9 月 23 日之前）",
    up: "比前 {{days}} 天多 {{percent}}", down: "比前 {{days}} 天少 {{percent}}", same: "和前 {{days}} 天差不多",
  },
  typical: { above: "是平常一天的 {{ratio}} 倍", below: "比平常一天低 {{percent}}%", about: "和平常一天差不多" },
  glance: { heading: "概览", before: "前 7 天 {{cost}}", perDay: "每天 {{cost}}", typical: "平常一天", median: "中位数", busiest: "最忙的一天" },
  calendar: "十周",
  places: { heading: "花在哪里", main: "主会话", other: "其他会话", cleared: "已清理的子会话", deleted: "已删除", project: "项目", space: "空间", group: "群聊", budget: "今天 {{today}} / {{limit}}" },
  tasks: "子会话", unnamed_other: "{{count}} 个记录已清理的", several: "同时为几个子会话",
  scheduled: "定时任务", runs_other: "{{count}} 次",
  turns: "最贵的几轮", more: "更多", trend: "走势", byHour: "每小时费用", byDay: "每天费用", models: "模型",
  cloud: "云端任务", cloudBilled: "{{cost}} 实付，另算",
  showMore_other: "再显示 {{count}} 个（{{cost}}）", showFewer: "收起",
  footnote: "按 API 标价估算，不是账单。",
  byWho: "按触发方的费用",
  category: {
    you: "对话", youHint: "由消息触发的对话：你的，或群里的",
    background: "后台", backgroundHint: "心跳，以及接手已完成后台工作的对话",
    scheduled: "定时", scheduledHint: "Cron 任务和其他定时对话",
    tasks: "子会话", tasksHint: "子会话自己的对话，以及所属会话为它们跑的对话",
  },
  lessThan: "<{{value}}",
  turn: {
    heartbeat: "心跳", background: "后台工作完成", restart: "重启之后", delegate: "代发的消息",
    cron: "定时任务", scheduled: "定时对话", other: "对话",
  },
  est: { label: "估", title: "由 Claude SDK 按 API 标价估算。如果你用的是订阅，这不是你实际付的钱。" },
  heatmap: {
    nothing: "{{day}}：没有记录", title: "{{day}}：{{cost}}", overcountedTitle: "{{day}}：{{cost}}（多算了，9 月 23 日修复之前）",
    overcountedLabel: "{{day}}：{{cost}}，多算了", top: "{{cost}}+", overcounted: "多算了（9 月 23 日之前）",
  },
  loading: "费用加载中",
  error: { cost_unavailable: "这个安装没有费用数据。", invalid_range: "这一天无法显示。", other: "暂时看不了费用。" },
  empty: { heading: "还没有记录", body: "从现在起每一轮对话都会写进用量账本，结束后估算费用马上就会显示在这里。" },
  byModel: {
    label: "按模型的费用", unknown: "没记录模型", turns: "轮数",
    input: "输入", output: "输出", cacheRead: "缓存读取", cacheWrite: "缓存写入",
  },
} satisfies Translation<typeof en>;
