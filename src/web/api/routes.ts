import { PAIR_PATH } from "../tailnet-pairing.js";
import { SUBAGENT_ID } from "../sdk-transcript.js";
import { SUBSESSION_ID, WEB_SETTING_KEYS } from "../protocol.js";
import type { Route } from "./route.js";
import * as chat from "./chat.js";
import * as files from "./files.js";
import * as home from "./home.js";
import * as login from "./login.js";
import * as mcp from "./mcp.js";
import * as push from "./push.js";
import * as shelf from "./shelf.js";
import * as spaces from "./spaces.js";
import * as streams from "./streams.js";
import * as study from "./study.js";
import * as tasks from "./tasks.js";
import * as takeover from "./takeover.js";

const SUBSESSION = SUBSESSION_ID.source.slice(1, -1);
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Narrower than `BOARD_TASK_ID` (protocol.ts): a listed task holding `.` or `:` answers 404 here. */
const TASK = SUBAGENT_ID.source.slice(1, -1);

/**
 * Every route under `/api/` and the gate it passes after the front door:
 * - `pair`: nothing more, before the login (tailnet-pairing.ts).
 * - `bootstrap`: the access token or the login cookie.
 * - `stream`: the login cookie; each stream counts itself.
 * - `read`: the login cookie. `owner-read`: and an owner conversation.
 * - `owner`: CSRF and JSON, the current epoch, the owner (`ownerWrite`). The
 *   gate for a new write.
 * - `csrf`: CSRF and body type; the handler checks epoch and owner itself.
 * First match serves; no two match one request. Every write needs its row in
 * tests/web-write-gate.test.ts. Anything else under `/api/` is 404.
 */
export const ROUTES: readonly Route[] = [
  { method: "*", path: PAIR_PATH, gate: "pair", handle: login.pair },
  { method: "GET", path: "/api/v1/bootstrap", gate: "bootstrap", handle: login.bootstrap },
  { method: "GET", path: "/api/v1/events", gate: "stream", handle: streams.events },
  { method: "GET", path: "/api/v1/screen", gate: "stream", handle: streams.screen },

  // Browser takeover: the stream also needs the owner and a one-time ticket from accept or token (api/takeover.ts).
  { method: "GET", path: new RegExp(`^/api/v1/takeovers/(${UUID})/stream$`), gate: "stream", handle: takeover.takeoverStream },
  { method: "POST", path: new RegExp(`^/api/v1/takeovers/(${UUID})/accept$`), gate: "owner", handle: takeover.acceptTakeover },
  { method: "POST", path: new RegExp(`^/api/v1/takeovers/(${UUID})/token$`), gate: "owner", handle: takeover.takeoverTicket },
  { method: "POST", path: new RegExp(`^/api/v1/takeovers/(${UUID})/input$`), gate: "owner", handle: takeover.takeoverInput },
  { method: "POST", path: new RegExp(`^/api/v1/takeovers/(${UUID})/finish$`), gate: "owner", handle: takeover.finishTakeover },

  // Chat
  { method: "GET", path: "/api/v1/sessions", gate: "read", handle: chat.sessions },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/messages$/, gate: "read", handle: chat.history },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/tools$/, gate: "read", handle: chat.tools },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/context$/, gate: "read", handle: chat.context },
  { method: "GET", path: "/api/v1/models", gate: "read", handle: chat.model },
  { method: "POST", path: "/api/v1/models", gate: "csrf", handle: chat.switchModel },
  { method: "GET", path: /^\/api\/v1\/messages\/([a-f0-9-]{36})$/, gate: "read", handle: chat.requestStatus },
  { method: "POST", path: "/api/v1/messages", gate: "csrf", handle: chat.sendMessage },
  { method: "POST", path: /^\/api\/v1\/messages\/([a-f0-9-]{36})\/dismiss$/, gate: "csrf", handle: chat.dismiss },
  { method: "POST", path: "/api/v1/compact-request", gate: "csrf", handle: chat.compact },
  { method: "POST", path: "/api/v1/stop", gate: "csrf", handle: chat.stop },
  { method: "POST", path: /^\/api\/v1\/credentials\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/, gate: "owner", handle: chat.answerCredential },
  { method: "POST", path: "/api/v1/permissions/revoke", gate: "owner", handle: chat.revokePermission },
  { method: "POST", path: /^\/api\/v1\/permissions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/, gate: "owner", handle: chat.answerPermission },
  { method: "POST", path: /^\/api\/v1\/decisions\/([1-9]\d{0,14})\/answer$/, gate: "owner", handle: chat.answerDecision },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/link-preview$/, gate: "read", handle: chat.linkPreview },

  // Spaces
  { method: "POST", path: "/api/v1/spaces", gate: "owner", handle: spaces.createSpace },
  { method: "PATCH", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})$/, gate: "owner", handle: spaces.updateSpace },
  { method: "DELETE", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})$/, gate: "owner", handle: spaces.deleteSpace },
  { method: "GET", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})\/instructions$/, gate: "owner-read", handle: spaces.spaceInstructions },
  { method: "PUT", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})\/instructions$/, gate: "owner", handle: spaces.saveSpaceInstructions },
  { method: "GET", path: /^\/api\/v1\/link-assets\/([a-f0-9]{32})$/, gate: "read", handle: chat.linkAsset },
  { method: "GET", path: /^\/api\/v1\/link-tiles\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})$/, gate: "read", handle: chat.linkTile },

  // Pictures and files in a chat; uploads
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/media$/, gate: "read", handle: files.media },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/file$/, gate: "read", handle: files.inboundFile },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/pdf$/, gate: "read", handle: files.sessionPdf },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/video$/, gate: "read", handle: files.sessionVideo },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/outgoing\/([a-f0-9]{32})$/, gate: "read", handle: files.outgoing },
  { method: "GET", path: /^\/api\/v1\/sessions\/([A-Za-z0-9_-]{43})\/tool-images\/([a-f0-9]{32})$/, gate: "read", handle: files.toolImage },
  { method: "GET", path: /^\/api\/v1\/uploads\/([a-f0-9]{32})$/, gate: "owner-read", handle: files.stagedUpload },
  { method: "POST", path: "/api/v1/uploads", gate: "csrf", contentType: "application/octet-stream", handle: files.upload },
  { method: "DELETE", path: /^\/api\/v1\/uploads\/([a-f0-9]{32})$/, gate: "csrf", handle: files.discardStagedUpload },

  // Tasks and sub-sessions
  { method: "GET", path: new RegExp(`^/api/v1/sessions/([A-Za-z0-9_-]{43})/tasks/(${TASK})/(transcript|output|command|brief)$`), gate: "read", handle: tasks.readTask },
  { method: "POST", path: new RegExp(`^/api/v1/sessions/([A-Za-z0-9_-]{43})/tasks/(${TASK})/(stop|background)$`), gate: "csrf", handle: tasks.taskAction },
  { method: "GET", path: "/api/v1/subsessions", gate: "read", handle: tasks.subsessions },
  { method: "GET", path: new RegExp(`^/api/v1/subsessions/(${SUBSESSION})$`), gate: "read", handle: tasks.subsession },
  { method: "GET", path: new RegExp(`^/api/v1/subsessions/(${SUBSESSION})/attachments/([a-f0-9]{32})$`), gate: "read", handle: tasks.subsessionAttachment },
  { method: "GET", path: new RegExp(`^/api/v1/subsessions/(${SUBSESSION})/attachments/([a-f0-9]{32})/pdf$`), gate: "read", handle: tasks.subsessionAttachmentPdf },
  { method: "POST", path: new RegExp(`^/api/v1/subsessions/(${SUBSESSION})/messages$`), gate: "csrf", handle: tasks.messageSubsession },
  { method: "POST", path: new RegExp(`^/api/v1/subsessions/(${SUBSESSION})/done$`), gate: "csrf", handle: tasks.markSubsessionDone },

  // Notifications to Tomo for iOS, and whether the owner is at a page
  { method: "PUT", path: "/api/v1/push/device", gate: "owner", handle: push.registerDevice },
  { method: "DELETE", path: "/api/v1/push/device", gate: "owner", handle: push.unregisterDevice },
  { method: "POST", path: "/api/v1/presence", gate: "owner", handle: push.presence },

  // Home
  { method: "GET", path: "/api/v1/home", gate: "read", handle: home.home },
  { method: "GET", path: "/api/v1/home/page", gate: "read", handle: home.homePage },
  { method: "GET", path: /^\/api\/v1\/home\/assets\/([^/]+)$/, gate: "read", handle: home.homeAsset },
  { method: "GET", path: /^\/api\/v1\/home\/models\/([^/]+)$/, gate: "read", handle: home.homeModel },
  { method: "POST", path: "/api/v1/home/snapshot", gate: "owner", handle: home.homeSnapshot },

  // Shelf
  { method: "GET", path: "/api/v1/shelf", gate: "read", handle: shelf.shelf },
  { method: "GET", path: "/api/v1/shelf/file", gate: "read", handle: shelf.shelfFile },
  { method: "GET", path: "/api/v1/shelf/pdf", gate: "read", handle: shelf.shelfPdf },
  { method: "GET", path: "/api/v1/shelf/video", gate: "read", handle: shelf.shelfVideo },
  // A project's files: read-only, by the Shelf's handlers.
  { method: "GET", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})\/files$/, gate: "read", handle: shelf.projectFiles },
  { method: "GET", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})\/files\/file$/, gate: "read", handle: shelf.shelfFile },
  { method: "GET", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})\/files\/pdf$/, gate: "read", handle: shelf.shelfPdf },
  { method: "GET", path: /^\/api\/v1\/spaces\/([A-Za-z0-9_-]{43})\/files\/video$/, gate: "read", handle: shelf.shelfVideo },
  { method: "DELETE", path: "/api/v1/shelf/file", gate: "owner", handle: shelf.shelfDelete },
  { method: "DELETE", path: "/api/v1/shelf/folder", gate: "owner", handle: shelf.shelfFolderDelete },
  { method: "POST", path: "/api/v1/shelf/folder", gate: "owner", handle: shelf.shelfFolderMake },
  { method: "POST", path: "/api/v1/shelf/restore", gate: "owner", handle: shelf.shelfRestore },
  { method: "PUT", path: "/api/v1/shelf/pin", gate: "owner", handle: shelf.shelfPin },

  // Study
  { method: "GET", path: "/api/v1/todos", gate: "read", handle: study.todos },
  { method: "POST", path: /^\/api\/v1\/todos\/(t-\d{1,15})\/resolve$/, gate: "owner", handle: study.resolveTodo },
  { method: "POST", path: /^\/api\/v1\/todos\/(t-\d{1,15})\/reopen$/, gate: "owner", handle: study.reopenTodo },
  { method: "GET", path: "/api/v1/memory/tree", gate: "read", handle: study.memoryTree },
  { method: "GET", path: "/api/v1/memory/file", gate: "read", handle: study.memoryFile },
  { method: "GET", path: "/api/v1/memory/checks", gate: "read", handle: study.memoryChecks },
  { method: "GET", path: "/api/v1/memory/overview", gate: "read", handle: study.memoryOverview },
  { method: "GET", path: "/api/v1/memory/folder", gate: "read", handle: study.memoryFolder },
  { method: "GET", path: "/api/v1/memory/search", gate: "read", handle: study.memorySearch },
  { method: "GET", path: "/api/v1/persona", gate: "read", handle: study.persona },
  { method: "PUT", path: /^\/api\/v1\/persona\/([A-Z]{1,16}\.md)$/, gate: "owner", handle: study.savePersona },
  { method: "GET", path: "/api/v1/cron", gate: "read", handle: study.cronJobs },
  { method: "POST", path: "/api/v1/cron", gate: "owner", handle: study.createCronJob },
  { method: ["PATCH", "DELETE"], path: /^\/api\/v1\/cron\/([A-Za-z0-9-]{1,64})$/, gate: "owner", handle: study.changeCronJob },
  { method: "GET", path: "/api/v1/cost", gate: "read", handle: study.cost },
  { method: "GET", path: "/api/v1/machine", gate: "read", handle: study.machine },
  { method: "GET", path: "/api/v1/config", gate: "read", handle: study.config },
  { method: "GET", path: "/api/v1/settings", gate: "owner-read", handle: study.settings },
  { method: "PATCH", path: new RegExp(`^/api/v1/settings/(${WEB_SETTING_KEYS.join("|")})$`), gate: "owner", handle: study.saveSetting },
  { method: "GET", path: "/api/v1/group-policies", gate: "owner-read", handle: study.groupPolicies },
  // PATCH saves, POST to /move moves; the other two pairings are 405 after CSRF.
  { method: ["PATCH", "POST"], path: /^\/api\/v1\/group-policies\/([A-Za-z0-9_-]{43})(\/move)?$/, gate: "csrf", handle: study.saveGroupPolicy },
  { method: "GET", path: "/api/v1/skills", gate: "read", handle: study.skills },
  { method: "GET", path: "/api/v1/usage", gate: "read", handle: study.usage },
  { method: "GET", path: "/api/v1/voice", gate: "read", handle: study.voice },
  { method: "POST", path: "/api/v1/voice", gate: "owner", handle: study.setVoiceLanguage },
  { method: "POST", path: "/api/v1/restart", gate: "owner", handle: study.restart },

  // MCP servers
  { method: "GET", path: "/api/v1/mcp", gate: "read", handle: mcp.mcpServers },
  { method: "POST", path: "/api/v1/mcp/reconnect", gate: "owner", handle: mcp.reconnectMcp },
  { method: "POST", path: "/api/v1/mcp/login", gate: "owner", handle: mcp.mcpLogin },
  { method: "POST", path: "/api/v1/mcp/login/complete", gate: "owner", handle: mcp.completeMcpLogin },
  { method: "POST", path: "/api/v1/mcp/servers", gate: "owner", handle: mcp.addMcpServers },
  { method: ["PATCH", "DELETE"], path: /^\/api\/v1\/mcp\/servers\/([^/]+)$/, gate: "owner", handle: mcp.editMcpServer },
];

/** The route that serves `method` on `pathname`, with what its pattern captured. */
export function findRoute(method: string | undefined, pathname: string): { route: Route; params: string[] } | undefined {
  for (const route of ROUTES) {
    if (route.method !== "*" && !(typeof route.method === "string" ? [route.method] : route.method).some((m) => m === method)) continue;
    if (typeof route.path === "string") {
      if (route.path === pathname) return { route, params: [] };
      continue;
    }
    const match = route.path.exec(pathname);
    if (match) return { route, params: match.slice(1) };
  }
  return undefined;
}
