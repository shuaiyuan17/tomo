import { z } from "zod";
import { defineTool, textResult } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import { MAX_TAKEOVER_REASON, TAKEOVER_PENDING_MS, type TakeoverRequester, type TakeoverService } from "../browser-takeover/service.js";
import { SPACE_NAME_RE, TAB_LABEL_RE } from "../browser-takeover/ego.js";

export const TAKEOVER_TOOL_NAMES = ["browser_takeover"] as const;

export const TAKEOVER_NOT_OWN =
  "browser_takeover is only for the owner's own conversation and the owner's own tasks. This turn is not the owner's alone (a group is part of it), so no request was made.";

export interface TakeoverToolDeps {
  service: TakeoverService;
  sessionKey: string;
  /** Who is asking, judged per call; undefined refuses (not the owner's own turn or task). */
  requester: () => TakeoverRequester | undefined;
  /** In a task: how to wait (it has no chat to end a turn into). */
  task?: boolean;
}

const takeoverToolSchema = {
  space: z.string().regex(SPACE_NAME_RE, "a task space name").describe("The exact name of your ego task space (as given to createTaskSpace)."),
  tab: z.string().regex(TAB_LABEL_RE, "a page label such as p1").describe("The page label of the tab the owner should operate, e.g. \"p1\"."),
  reason: z.string().trim().min(1).max(MAX_TAKEOVER_REASON).describe("One short line the owner reads on the card: what they need to do there (e.g. \"solve the CAPTCHA to sign in\")."),
};

const PENDING_MINUTES = TAKEOVER_PENDING_MS / 60_000;

export function buildTakeoverTools({ service, sessionKey, requester, task }: TakeoverToolDeps): RuntimeTool[] {
  return [
    defineTool(
      "browser_takeover",
      [
        "Ask the owner to take over one tab of your ego-browser task space from the web UI, for a step only a person should do: a CAPTCHA or other human check, a two-factor prompt, a sign-in they must type themselves. They see that tab live, click and type into it, and hand it back. The space stays yours throughout: never call task.handOff() for this (it pauses every browser command, the takeover's too).",
        "",
        "Before a CAPTCHA, unless the owner has told you otherwise: ask them first; if they agree you may try it yourself once; only if that fails, call this. Do not call it for anything you can do yourself, to show the owner a page, or for a step they already declined.",
        "",
        `It returns at once ({status:"pending", id, site}) and the owner gets a card in the web UI and a ring in their chat. Then stop using that space and end the turn; do not poll. A later <tomo-event type="browser-takeover"> says how it ended: done (handed back, with the tab's URL), failed (they could not, or declined), or expired (nobody came within ${PENDING_MINUTES} minutes, or the takeover ran out of time). Then continue with useTaskSpace(). Only one takeover can be open at a time, across all conversations; while the owner has the tab, every ego-browser command (yours and any other conversation's) is refused. If the tab is closed or replaced before the owner takes over, nothing opens and the event says so: look, then ask again if still needed. Any agent-owned space can be named; the card shows the owner the space's name and which conversation asked, and they decide. Let your own browser commands finish before you call this: while any run, the owner is told so before taking over.`,
        ...(task ? ["", `You are a task: before ending the turn, schedule a check-back about ${PENDING_MINUTES + 2} minutes out (schedule_create), so you are woken even if the event is late.`] : []),
      ].join("\n"),
      takeoverToolSchema,
      async ({ space, tab, reason }) => {
        const who = requester();
        if (!who) return textResult(TAKEOVER_NOT_OWN, true);
        const result = await service.request({ sessionKey, requester: who, space, tab, reason });
        if (result.status === "refused") return textResult(result.reason, true);
        return textResult(JSON.stringify({
          status: "pending", id: result.id, site: result.site, expires_at: new Date(result.expiresAt).toISOString(),
          note: "The owner has been asked. Leave that space alone until the browser-takeover event arrives, and end the turn now.",
        }));
      },
      { searchHint: "browser takeover captcha two-factor 2fa human verification owner ego hand over tab" },
    ),
  ];
}
