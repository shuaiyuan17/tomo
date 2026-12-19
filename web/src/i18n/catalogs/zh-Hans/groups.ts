import type { Translation } from "../../../../../src/i18n/catalog.js";
import type { groups as en } from "../en/groups.js";

export const groups = {
  list: "群", choose: "选择群", unnamed: "没有名字的群", empty: "还没有群聊。", missing: "这个群已经不在了。",
  level: { heading: "权限", basic: "基本", mac: "整台电脑", me: "和我一样" },
  about: { basic: "只用自己的文件夹，和你在下面加的", mac: "能动任何文件和 App。私密记忆不主动给，但读得到", me: "没有限制，私密记忆也能看" },
  row: { folders: "文件夹", servers: "MCP 服务器", ask: "不够时来问我", commands: "运行命令", localhost: "连本机服务", memory: "私密记忆", blocked: "始终不给看", subsessions: "后台任务" },
  hint: {
    servers: "用你的权限运行，不受这里的限制", ask: "关掉后，超出的请求直接拒绝", commands: "在沙箱里运行",
    localhost: "比如本机的开发服务器", blocked: "在上面的文件夹里也不行", subsessions: "群里可以派后台任务，权限不超过这个群",
  },
  more: "更多",
  access: { read: "只读", write: "可读写", label: "{{path}} 的权限" },
  memory: { open: "看得到", blocked: "看不到", notLoaded: "不主动给，但读得到" },
  add: { folder: "添加文件夹", server: "添加服务器", submit: "添加", path: "文件夹路径", name: "或填名字", none: "已知的都加上了" },
  remove: "移除 {{name}}",
  from: { config: "config.json", plugin: "插件", project: "工作区", claudeai: "claude.ai", session: "session" },
  server: { restart: "重启后可用", summoned: "拉进你的私聊时才能用" },
  more_count: "+{{count}}",
  tag: { older: "旧设置", restart: "要重启", problem: "没生效", unsaved: "没保存" },
  note: {
    localhostMemory: "这样能读到私密记忆", memoryLocalhost: "本机服务能绕过去读到",
    localhostCommands: "要先能运行命令", commandsLocalhost: "连本机服务要用到它",
    localhostBlocked: "这样能读到“始终不给看”的文件夹", blockedLocalhost: "本机服务还是能读到",
    folderBlocked: "被“始终不给看”里的 {{other}} 挡住了", blockedFolder: "把 {{other}} 整个挡住了",
    pathForm: "要写完整路径，比如 ~/Projects", pathMissing: "这个链接指向的地方不存在", pathHome: "这是整个主目录，请选里面的文件夹",
    pathTomo: "Tomo 自己的文件不能给", pathClosed: "对所有群都不开放", pathRunsLater: "里面的东西以后会自动运行，只能给只读", pathReadOnly: "群不能改这里",
    denyLink: "这是个链接，请填真实路径", denyMemory: "记忆有单独的设置", denyLoaded: "Tomo 每个对话都会读它", serverName: "这不是服务器的名字", serverBuiltIn: "每个群本来就有",
    mix: "这几项设置合不到一起，选一个",
  },
  fix: { turnOff: "关掉", turnOn: "打开", notLoaded: "改成读得到", unblock: "清空", remove: "移除", readOnly: "改成只读" },
  save: {
    action: "保存", running: "正在保存…", cancel: "取消", unsaved: "还没保存", toFix_other: "还有 {{count}} 处要改",
    changed: "你改的时候，这里在别处被改过了。", reload: "看新的设置", offline: "没连上，现在保存不了",
    unread: "已经保存，页面还没读到新的设置",
    unreadable: "config.json 读不了，没有保存", tooLarge: "config.json 会变得太大", restarted: "Tomo 重启过了，再试一次", failed: "没保存成功，再试一次",
  },
  confirm: {
    title: "给“{{group}}”更多权限？", action: "确认",
    mac: "读写任何文件，操作 App", macMemory: "私密记忆不主动给，但读得到", me: "你能做的它都能做，包括看私密记忆", meRestart: "重启后生效",
    localhost: "连接本机服务", memory: "私密记忆不主动给，但读得到", server: "以你的权限使用 {{name}}", lists: "加过的文件夹和服务器会清掉", subsessions: "派后台任务，权限不超过这个群",
  },
  older: {
    title: "还在用旧设置，搬过来才能在这里改。", action: "搬过来…", running: "正在搬…", confirmTitle: "把“{{group}}”搬到新设置？", same: "它能做的事不变。", changes: "只有这些会变，其余照旧。", confirm: "搬过来",
    signIn: "{{path}} 会关掉（登录信息）", readOnly: "{{path}} 变成只读", dropped: "{{path}} 不再给", localPages: "不能再打开这台电脑上的网页服务",
    localPagesShared: "它的任务里，以及和别的对话共用的回合里，不能再打开这台电脑上的网页服务", handover: "和别的群之间不能再互相派活",
    refused: "旧设置没法直接搬：{{problem}}",
    sharedTurns: "和别的对话共用的回合里，不再有旧设置给的权限", folderList: "文件夹清单会去掉，它本来就能看所有文件夹",
  },
  problem: {
    config: "config.json 读不了，先把文件改好。", notInForce: "config.json 里有地方不对，里面的群设置没生效，还在用之前的。",
    unreadable: "config.json 里这个群的设置看不懂，请在文件里改好。", twice: "旧设置里也有这个群。保存后以这里为准。",
  },
  restart: { stillOwner: "重启之前，它还是和你一样。", access: "重启后生效。", servers: "新加的服务器里有重启后才能用的。" },
} as const satisfies Translation<typeof en>;
