import type { Translation } from "../../../../../src/i18n/catalog.js";
import type { cron as en } from "../en/cron.js";

export const cron = {
  status: { interrupted: "被中断", error: "上次运行失败", empty: "上次运行没有回复", ok: "上次运行正常" },
  paused: "已暂停", oneShot: "一次性", nextRun: "下次运行", lastRun: "上次运行", lastAt: "{{status}}（{{when}}）", message: "消息",
  messageMore: "展开完整消息", messageLess: "收起消息",
  summary: { scheduled: "{{count}} 个在计划中", paused: "{{count}} 个已暂停" },
  empty: "没有定时任务。", gone: "这个任务已经不在计划里了。",
  error: {
    cron_changed: "打开后这个任务被改过。列表已刷新，看一下再试。",
    job_not_found: "这个任务已经不存在了。",
    unschedulable: "这个计划之后不会再运行了，所以无法恢复。",
    epoch_changed: "页面加载后 Tomo 重启过。列表已刷新，看一下再试。",
    owner_setup_required: "Tomo 现在没有主人的对话，所以没有改动。",
    cron_unavailable: "无法读写 cron 存储。",
    other: "没能确认改动。刷新后先检查任务再试。",
  },
  confirm: {
    pauseTitle: "暂停“{{name}}”？", pause: "暂停任务", pauseBody: "恢复之前不会再运行。已经在运行的不会被停止。",
    resumeTitle: "恢复“{{name}}”？", resume: "恢复任务",
    resumeOverdue: "计划时间已经过了，调度器下次检查时（约 30 秒内）就会运行。", resumeBody: "会按计划继续运行。",
    deleteTitle: "删除“{{name}}”？", delete: "删除任务",
    deleteBody: "任务会从计划中移除，这里无法撤销。已经在运行的不会被停止。",
  },
  pause: "暂停", resume: "恢复", delete: "删除", pauseLabel: "暂停 {{name}}", resumeLabel: "恢复 {{name}}", deleteLabel: "删除 {{name}}",
  schedule: "计划", session: "session",
  scheduleWords: {
    once: "一次", daily: "每天 {{time}}", weekdays: "工作日 {{time}}", weekly: "每{{day}} {{time}}", days: "{{days}} {{time}}",
    hourlyAt: "每小时第 {{minute}} 分", inZone: "{{schedule}}（{{zone}}）",
    everyDays_other: "每 {{count}} 天", everyHours_other: "每 {{count}} 小时",
    everyMinutes_other: "每 {{count}} 分钟", everySeconds_other: "每 {{count}} 秒",
  }, working: "处理中…", offline: "连接后才能修改。",
  edit: "编辑", editLabel: "编辑 {{name}}", add: "新建任务",
  form: {
    addTitle: "新建任务", editTitle: "编辑 {{name}}", name: "名称", when: "时间", message: "消息",
    messagePlaceholder: "运行时发给 Tomo 的话",
    mode: { days: "按星期", every: "重复", once: "一次", custom: "Cron" },
    at: "日期和时间", time: "时间", days: "星期", every: "每", expr: "Cron 表达式",
    unit: { minutes: "分钟", hours: "小时", days: "天" }, unitLabel: "单位",
    exprHint: "分 时 日 月 星期",
    save: "保存", saving: "保存中…", create: "添加任务", creating: "添加中…",
    problem: {
      name: "起个名字。", message: "写上要发的消息。", at: "选一个日期和时间。", past: "这个时间已经过了。",
      time: "选一个时间。", days: "至少选一天。", every: "填整数，1 分钟到 366 天之间。", expr: "五或六段，用空格隔开。",
    },
    error: {
      invalid_schedule: "调度器读不懂这个计划。", unschedulable: "这个计划之后不会再运行。",
      cron_running: "正在运行，稍后再改。",
      invalid_cron_change: "表单里有内容没被接受，检查一下名称和消息。",
    },
  },
} satisfies Translation<typeof en>;
