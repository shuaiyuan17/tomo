import type { Translation } from "../../../../../src/i18n/catalog.js";
import type { takeover as en } from "../en/takeover.js";

export const takeover = {
  label: "接管浏览器", address: "网址", alt: "浏览器标签页", giveBack: "还给 {{agent}}", cantDo: "搞不定",
  status: { connecting: "连接中…", reconnecting: "重新连接中…", live: "实时", ended: "已结束", hidden: "标签页当前不可见" },
  newTab: "页面打开了新标签页，已切过去（{{label}}）。",
  dialog: { alert: "页面提示", confirm: "页面询问", prompt: "页面询问", beforeunload: "要离开这个页面吗？", ok: "确定", cancel: "取消", answer: "回答" },
  type: { label: "输入到页面", placeholder: "在这里打字，再点发送", send: "发送", enter: "回车", backspace: "删除" },
  ended: { done: "已交还。", failed: "已结束。", expired: "接管已结束。", closed: "接管已结束。", replaced: "已在别的屏幕上打开。" },
  error: { input: "输入没送到标签页。", finish: "结束失败，再试一次。" },
  hold: { origin: "页面跳到了别的网站", tab: "切到了页面新开的标签页", frame: "页面里加载了别的网站的内容",
    start: "页面已经从 {{from}} 变成了这个地址", stale: "页面刚变了，你刚才的操作没有送过去", ask: "在你确认之前，输入不会送过去。先看一眼地址。", go: "继续" },
  fit: "适应屏幕", close: "关闭",
} satisfies Translation<typeof en>;
