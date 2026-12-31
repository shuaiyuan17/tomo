import type { Translation } from "../../../../../src/i18n/catalog.js";
import type { machine as en } from "../en/machine.js";

export const machine = {
  unavailable: "拿不到",
  cpu: {
    title: "CPU", busy: "很忙", cores_other: "{{count}} 核",
    load: "负载 {{one}} · {{five}} · {{fifteen}}", loadHint: "最近 1、5、15 分钟平均有多少进程在抢 CPU。超过核数就说明有活在排队。",
    noLoad: "负载拿不到", meter: "CPU 占用",
  },
  memory: {
    title: "内存", swap: "Swap {{used}} / {{total}}", noSwap: "没用到 Swap", swapUnknown: "Swap 拿不到", meter: "内存占用",
    pressure: { normal: "压力正常", warning: "压力偏高", critical: "压力很高", unknown: "压力拿不到" },
  },
  history: {
    cpuLabel: "最近一小时的 CPU 占用", memoryLabel: "最近一小时的内存占用",
    start: "1 小时前", now: "现在", collecting: "正在采集，曲线会在一小时内逐渐补齐。",
    point: "{{time}} · {{value}}", none: "没有读数",
  },
  disks: {
    title: "磁盘", system: "系统盘", unread: "有块磁盘读不到", free: "剩 {{free}}，共 {{total}}",
    used: "已用 {{percent}}", usedLabel: "{{name}}：已用 {{percent}}", nearlyFull: "快满了",
    role: { data: "Tomo 数据", workspace: "工作区", backup: "备份" },
  },
  processes: {
    title: "占用最高的进程", sortLabel: "排序", byCpu: "CPU", byMemory: "内存", name: "进程",
    cpuHint: "相当于单核的 {{percent}}", unavailable: "这台机器暂时拿不到进程列表。",
    tomo: "{{agent}} 合计", tomoCount_other: "{{count}} 个进程",
    kind: { daemon: "Tomo", web: "Tomo 网页", claude: "Claude", codex: "Codex", channel: "消息通道", helper: "Tomo 启动的" },
    owner: "你的对话", group: "群聊", otherSession: "其他对话", task: "任务", taskTitled: "任务 · {{title}}",
  },
  uptime: "已开机 {{duration}}", uptimeUnknown: "开机时长拿不到",
  refreshNote: "页面开着时每隔几秒更新一次。CPU 数字都是占整台机器的比例。",
  stale: "没在更新 · 上次读取 {{time}}",
} satisfies Translation<typeof en>;
