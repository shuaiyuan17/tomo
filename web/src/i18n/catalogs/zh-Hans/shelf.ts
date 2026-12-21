import type { Translation } from "../../../../../src/i18n/catalog.js";
import type { shelf as en } from "../en/shelf.js";

export const shelf = {
  label: "书架",
  count_other: "{{count}} 件",
  refresh: "刷新",
  empty: "这里还空着。让{{agent}}做份报告、一套幻灯片或者一个小工具，做好就会放到书架上。",
  error: { unreadable: "书架文件夹读不了，去 Mac 上看看 ~/.tomo/workspace/shelf。", other: "书架没加载出来，稍后再试。" },
  truncated: "书架上的东西比这里列出的多。",
  missing: "书架上已经没有「{{name}}」了。",
  kind: { page: "网页", markdown: "笔记", text: "文本", pdf: "PDF", image: "图片", slides: "幻灯片", document: "文档", spreadsheet: "表格", video: "视频", file: "文件" },
  open: "打开{{title}}",
  download: "下载 {{name}}",
  failed: "没打开，再试一次。",
  back: "回到书架",
  sandboxed: "{{time}}更新 · 在沙箱里离线运行",
  menu: { label: "视图和筛选", view: "视图", type: "类型", sort: "排序" },
  view: { list: "列表", grid: "网格" },
  sort: { recent: "最近修改", name: "名称", size: "大小" },
  filter: { all: "全部", apps: "应用", docs: "文档", pdf: "PDF", images: "图片", slides: "幻灯片", other: "其他", clear: "显示全部，不只{{type}}" },
  week: { today: "今天", thisWeek: "本周", earlier: "更早" },
  search: { label: "搜索书架", placeholder: "搜索", cancel: "取消", none: "没有找到“{{query}}”。", results_other: "{{count}} 个结果" },
  folder: {
    section: "文件夹",
    open: "打开文件夹 {{name}}",
    nothing: "这个文件夹里还没有东西。",
    missing: "书架上已经没有「{{name}}」这个文件夹了。",
  },
  pane: {
    pick: "在左边选一项，在这里预览。",
    expand: "全屏", collapse: "退出全屏",
    noPreview: "这种文件没法预览。",
    newTab: "新标签页", newTabLabel: "在新标签页打开 {{name}}",
    download: "下载",
    loading: "加载中…",
    truncated: "只显示了前 {{shown}}。",
  },
} satisfies Translation<typeof en>;
