import type { Translation } from "../../catalog.js";
import type { activity as en } from "../en/activity.js";

export const activity = {
  line: {
    memoryCreate: "新建了 {{path}}", memoryWrite: "重写了 {{path}}", memoryEdit: "改了 {{path}}", memoryAppend: "往 {{path}} 里加了内容",
    memoryMove: "把 {{from}} 挪到了 {{to}}", memoryDelete: "删了 {{path}}", memoryRead: "读了 {{path}}",
    memoryList: "列了记忆文件", memoryListIn: "列了 {{prefix}} 下的记忆文件", memorySearch: "在记忆里搜了“{{query}}”",
    aTask: "一个任务", taskNamed: "「{{title}}」", taskSpawn: "开了一个任务 · {{title}}", 
    taskMessage: "给{{task}}带了话", taskMessageHeld: "给{{task}}的话先留着",
    taskCancel: "取消了{{task}}", taskDone: "把{{task}}标成已处理", taskNeedsOwner: "把{{task}}重新标成需要你处理",
    taskStatusOne: "看了一下{{task}}", taskStatusAll: "看了一下任务",
    sendYou: "给你发了消息", sendTo: "给 {{name}} 发了消息", delegateYou: "请你的对话给你写一条", delegateTo: "请 {{name}} 那边写一条",
    toMain: "给主会话的留话", toProject: "给项目的消息", toProjectNamed: "给 {{name}} 的消息",
    react: "回应了 {{emoji}}", unreact: "撤回了一个回应", edit: "改了一条消息", unsend: "撤回了一条消息", rename: "把群名改成了“{{title}}”",
    listSessions: "列了对话",
    todoAdd: "加了一条待办 · {{title}}", todoAddId: "加了 {{id}} · {{title}}",
    todoDone: "关了 {{id}}", todoDrop: "放弃了 {{id}}", todoSnooze: "推后了 {{id}}", todoHandoff: "把 {{id}} 交给了你",
    todoList: "列了待办",
    scheduleCreate: "定了一个任务“{{name}}”", scheduleRemove: "删了定时任务 {{id}}", schedulePause: "暂停了定时任务 {{id}}",
    scheduleResume: "恢复了定时任务 {{id}}", scheduleList: "列了定时任务",
    permissionRead: "向你要读权限 · {{path}}", permissionWrite: "向你要写权限 · {{path}}",
    credential: "向你要一个凭据 · {{name}}",
    petStatus: "看了看宠物", petFeed: "喂了宠物", petTreat: "给宠物吃了零食", petPlay: "陪宠物玩了",
    petSleep: "哄宠物睡了", petWake: "叫醒了宠物", petHatch: "孵出了 {{name}}",
    homeCheck: "检查了小屋",
    recall: "在以前的对话里搜了“{{query}}”", recallMore: "在以前的对话里搜了“{{query}}”等 {{count}} 个词", recallBrowse: "翻了翻以前的对话",
    rollupDaily: "收了一天的摘要", rollupWeekly: "收了一周的摘要", rollupMonthly: "收了一个月的摘要", rollupYearly: "收了一年的摘要",
    rollupPeriod: "{{what}} · {{period}}",
    personCreated: "把 {{name}} 加进了人物", personUpdated: "更新了 {{name}} 的档案", listPeople: "列了人物",
  },
} satisfies Translation<typeof en>;
