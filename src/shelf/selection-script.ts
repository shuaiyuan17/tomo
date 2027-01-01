import { SHELF_QUOTE_MAX } from "./quote.js";

/**
 * The script the server puts at the head of a Shelf page shown in the app's
 * iframe (`?selection=1`), and only there: the frame is an opaque origin, so
 * the app cannot read what is selected in it. It tells the app the selected
 * words and where they are, and nothing else; the page can send the same
 * message itself, so the app takes it as a claim (web/src/frame-selection.ts).
 *
 * It must not be noticed by the page: it runs first (before a policy of the
 * page's own could stop it), takes itself out of the document, only listens
 * (passive, never stopping an event), and defines nothing.
 */

const SCRIPT = `(function(){var d=document,w=window,p=w.parent,me=d.currentScript;if(me)me.remove();if(p===w)return;
var post=p.postMessage.bind(p),later=w.setTimeout.bind(w),never=w.clearTimeout.bind(w),pick=w.getSelection.bind(w),timer,held=false,last="";
function tell(){var m={type:"tomo-shelf-selection",text:""};try{var s=pick();if(s&&s.rangeCount&&!s.isCollapsed){var e=d.activeElement,t=e&&/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName)?"":String(s).trim();
if(t){var r=s.getRangeAt(0).getBoundingClientRect();m.text=t.slice(0,${SHELF_QUOTE_MAX + 1});m.rect={left:r.left,top:r.top,right:r.right,bottom:r.bottom}}}}catch(x){m={type:"tomo-shelf-selection",text:""}}
var now=JSON.stringify(m);if(now===last)return;last=now;post(m,"*")}
function soon(){never(timer);if(!held)timer=later(tell,120)}
var o={capture:true,passive:true};
d.addEventListener("selectionchange",soon,o);w.addEventListener("scroll",soon,o);w.addEventListener("resize",soon,o);
w.addEventListener("pointerdown",function(e){held=e.pointerType==="mouse"},o);
["pointerup","pointercancel","blur"].forEach(function(n){w.addEventListener(n,function(){held=false;soon()},o)})})()`;

const TAG = Buffer.from(`<script>${SCRIPT}</script>`);
/** How far in the page's opening tags are looked for. */
const HEAD_BYTES = 64 * 1024;
const ATTRIBUTES = `(?:\\s(?:"[^"]*"|'[^']*'|[^'">])*)?`;
/** What may stand between them: a comment, and a `<?xml …?>` line, which a browser reads as one. */
const GAP = "(?:\\s|<!--[\\s\\S]*?-->|<\\?[^>]*>)*";
/** From the start of the page: its doctype, `<html>` and `<head>`, whichever are there, so the document is built as it would be without the script. */
const OPENING = new RegExp(`^(?:\\u00ef\\u00bb\\u00bf)?${GAP}(?:<!doctype[^>]*>${GAP})?(?:<html${ATTRIBUTES}>${GAP})?(?:<head${ATTRIBUTES}>)?`, "i");

/** The page's bytes in order, the script among them; the page's own are untouched. */
export function withSelectionScript(page: Buffer): Buffer[] {
  // UTF-16, by its mark: anything put before it, or in one byte a character, would garble the page.
  if ((page[0] === 0xff && page[1] === 0xfe) || (page[0] === 0xfe && page[1] === 0xff)) return [page];
  // One character a byte, so a length in the text is an offset in the file.
  const at = OPENING.exec(page.subarray(0, HEAD_BYTES).toString("latin1"))?.[0].length ?? 0;
  return [page.subarray(0, at), TAG, page.subarray(at)];
}
