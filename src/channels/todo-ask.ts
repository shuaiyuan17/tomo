import { neutralizeMarkerDelimiters } from "./text-utils.js";
import { OPENS } from "../sessions/leading-markers.js";
import type { WebTodoRef } from "../web/protocol.js";
import type { TodoItem } from "../todos/store.js";

/**
 * "Chat about this" on a todo: a web message that names one. The agent gets
 * the item as it is when the message arrives, the page a card with its title.
 */

const WAITING = { me: "you", owner: "the owner", external: "someone else" } as const satisfies Record<TodoItem["waiting_on"], string>;

export function todoRef(item: TodoItem): WebTodoRef {
  return { id: item.id, title: item.title };
}

/**
 * `[Asking about a todo: "<title>" (todo:<id>), waiting on …]`, leading the
 * message as a Shelf file's does; the page finds it again in the transcript
 * (web/src/attachments.ts).
 */
export function formatTodoMarker(item: TodoItem): string {
  const quoted = (text: string) => `"${neutralizeMarkerDelimiters(text.replace(/\s+/g, " ").trim()).replace(/"/g, "'")}"`;
  return `${OPENS.todo}: ${quoted(item.title)} (todo:${item.id}), waiting on ${WAITING[item.waiting_on]}. Next step: ${quoted(item.next)}.${item.ref ? ` Ref: ${quoted(item.ref)}.` : ""}]`;
}
