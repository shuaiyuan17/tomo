// A stand-in for `ego-browser nodejs` (tests only): reads a script on stdin and
// runs it with fake `listTaskSpaces` / `useTaskSpace` globals, one space
// ("shop", id 7) holding tabs p1 (target T1) and p9 (T9). The tabs paint a tiny JPEG while a
// screencast runs, one unacked frame at a time, as Chrome does.
//
// Arguments: the file each CDP call is appended to as a JSON line
// ({ label, method, params }), with { forbidden } for any reach past
// page()/tabs() on the space (task.cdp, task.handOff...); then the space's
// ownership (default "agent"); then "dup" for a second space named "shop". Arguments, not env: the web process runs it
// with a bare environment.
// A left press on p1 at x >= 700: y < 100 opens p2 (a popup p1 opened),
// 100 <= y < 200 opens p3 (a tab nothing shown opened), y >= 200 sends p1 to
// another origin; at x < 700 and y >= 500, to another path on its own origin.
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { appendFileSync } from "node:fs";

const JPEG = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
const [logFile, ownership = "agent", extra] = process.argv.slice(2);
const record = (entry) => { if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`); };

const tabs = [
  { label: "p1", targetId: "T1", url: "http://example.test/login", title: "Sign in" },
  { label: "p9", targetId: "T9", url: "http://example.test/other", title: "Other" },
];
const pages = new Map();

function page(label) {
  if (pages.has(label)) return pages.get(label);
  const state = { queue: [], casting: false, unacked: false, seq: 0, timer: undefined };
  const paint = () => {
    if (!state.casting || state.unacked) return;
    state.unacked = true;
    state.queue.push({ method: "Page.screencastFrame", params: { data: JPEG, sessionId: ++state.seq, metadata: { deviceWidth: 800, deviceHeight: 600, pageScaleFactor: 1, offsetTop: 0 } } });
  };
  const p = {
    async cdp(method, params) {
      record({ label, method, params });
      if (method === "Page.startScreencast") { state.casting = true; state.timer = setInterval(paint, 50); paint(); }
      else if (method === "Page.stopScreencast") { state.casting = false; clearInterval(state.timer); }
      else if (method === "Page.screencastFrameAck") { state.unacked = false; }
      else if (method === "Page.captureScreenshot") return { data: JPEG };
      else if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
      else if (method === "Target.getTargetInfo") {
        const tab = tabs.find((t) => t.label === label);
        return { targetInfo: { targetId: tab?.targetId, ...(tab?.opener ? { openerId: tab.opener } : {}) } };
      } else if (method === "Input.dispatchMouseEvent" && label === "p1" && params.type === "mousePressed") {
        const go = (url) => { tabs.find((t) => t.label === "p1").url = url; state.queue.push({ method: "Page.frameNavigated", params: { frame: { id: "F1", url } } }); };
        if (params.x >= 700 && params.y < 100 && !tabs.some((t) => t.label === "p2")) tabs.push({ label: "p2", targetId: "T2", url: "http://example.test/popup", title: "Popup", opener: "T1" });
        else if (params.x >= 700 && params.y >= 100 && params.y < 200 && !tabs.some((t) => t.label === "p3")) tabs.push({ label: "p3", targetId: "T3", url: "http://example.test/unrelated", title: "Unrelated" });
        else if (params.x >= 700 && params.y >= 200) go("http://other.test/next?code=secret");
        else if (params.x < 700 && params.y >= 500) go("http://example.test/after");
      }
      return {};
    },
    async events() { return state.queue.splice(0); },
  };
  pages.set(label, p);
  return p;
}

const space = new Proxy({ spaceId: 7, page, tabs: async () => tabs.map(({ opener: _opener, ...t }) => ({ ...t })) }, {
  get(target, key) {
    if (key === "page" || key === "tabs" || key === "spaceId") return target[key];
    if (key !== "then") record({ forbidden: String(key) });
    return undefined;
  },
});
const listTaskSpaces = async () => [{ id: 7, name: "shop", ownership }, { id: 1, name: "", ownership: "user" },
  // "dup": a second space under the same name (one recreated while the first lingers).
  ...(extra === "dup" ? [{ id: 8, name: "shop", ownership: "agent" }] : [])];
const useTaskSpace = async (name) => { if (name !== "shop") throw new Error("no such space"); return space; };

let script = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) script += chunk;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
try {
  await new AsyncFunction("listTaskSpaces", "useTaskSpace", script)(listTaskSpaces, useTaskSpace);
  process.exit(0);
} catch (error) {
  record({ error: String(error?.message ?? error) });
  process.exit(1);
}
