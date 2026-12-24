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
// 100 <= y < 200 opens p3 (a tab nothing shown opened), 200 <= y < 300 sends
// p1 to another origin, y >= 300 to another origin and 300 ms later to a
// third. At x < 700: 300 <= y < 400 loads a frame from p1's own origin,
// 400 <= y < 500 a frame from another site (its own target, as Chrome reports
// one), y >= 500 sends p1 to another path on its own origin. A left press on
// p2 at x >= 700, y < 100 opens p4, whose opener is p1 (not the tab shown).
// A file <log>.sites, { url, go, frame, link }, puts p1 on real-looking sites: its
// address at the start, the addresses each 200 <= y < 300 press goes to in
// turn (`link`: on the release, as a link does in Chrome, not on the press), and
// the other-target frame's address. A file <log>.go sends p1 to the address in
// it, by itself, as of the next look at its events.
import process from "node:process";
import { clearInterval, setInterval, setTimeout } from "node:timers";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";

const JPEG = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
const [logFile, ownership = "agent", extra] = process.argv.slice(2);
const record = (entry) => { if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`); };

const sites = logFile && existsSync(`${logFile}.sites`) ? JSON.parse(readFileSync(`${logFile}.sites`, "utf8")) : {};

const tabs = [
  { label: "p1", targetId: "T1", url: sites.url ?? "http://example.test/login", title: "Sign in" },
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
      else if (method === "Page.getFrameTree") return { frameTree: { frame: { id: `F-${label}`, url: tabs.find((t) => t.label === label)?.url ?? "" } } };
      else if (method === "Target.getTargetInfo") {
        const tab = tabs.find((t) => t.label === label);
        return { targetInfo: { targetId: tab?.targetId, ...(tab?.opener ? { openerId: tab.opener } : {}) } };
      } else if (method === "Input.dispatchMouseEvent" && label === "p1" && params.type === (sites.link ? "mouseReleased" : "mousePressed")) {
        const go = (url) => { tabs.find((t) => t.label === "p1").url = url; state.queue.push({ method: "Page.frameNavigated", params: { frame: { id: "F-p1", url } } }); };
        const { x, y } = params;
        if (x >= 700 && y < 100 && !tabs.some((t) => t.label === "p2")) tabs.push({ label: "p2", targetId: "T2", url: "http://example.test/popup", title: "Popup", opener: "T1" });
        else if (x >= 700 && y >= 100 && y < 200 && !tabs.some((t) => t.label === "p3")) tabs.push({ label: "p3", targetId: "T3", url: "http://example.test/unrelated", title: "Unrelated" });
        else if (x >= 700 && y >= 200 && y < 300) go(sites.go?.shift() ?? "http://other.test/next?code=secret");
        else if (x >= 700 && y >= 300) { go("http://other.test/next"); setTimeout(() => go("http://third.test/c"), 300); }
        else if (y >= 300 && y < 400) state.queue.push({ method: "Page.frameNavigated", params: { frame: { id: "F-own", parentId: "F-p1", url: "http://example.test/frame" } } });
        else if (y >= 400 && y < 500) state.queue.push({ method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "F-widget", type: "iframe", url: sites.frame ?? "http://widget.test/c?k=1" } } });
        else if (y >= 500) go("http://example.test/after");
      } else if (method === "Input.dispatchMouseEvent" && label === "p2" && params.type === "mousePressed" && params.x >= 700 && params.y < 100 && !tabs.some((t) => t.label === "p4")) {
        tabs.push({ label: "p4", targetId: "T4", url: "http://example.test/p4", title: "Opened by p1", opener: "T1" });
      }
      return {};
    },
    async events() {
      if (label === "p1" && logFile && existsSync(`${logFile}.go`)) {
        const url = readFileSync(`${logFile}.go`, "utf8");
        rmSync(`${logFile}.go`);
        tabs.find((t) => t.label === "p1").url = url;
        state.queue.push({ method: "Page.frameNavigated", params: { frame: { id: "F-p1", url } } });
      }
      return state.queue.splice(0);
    },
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
