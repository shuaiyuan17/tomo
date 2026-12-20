/**
 * What a page says about itself in its head: Open Graph and Twitter card
 * tags, and its <title>. Read from the first bytes of the page only (the
 * fetch stops at `</head>`); a regular-expression reading, not a parser,
 * since only these few tags are wanted and nothing found here is ever
 * rendered as HTML.
 */

export interface PageMeta {
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
  /** og:type, lower case ("music.song", "website"). */
  type?: string;
}

/** The longest a field is kept; a page's title can be anything. */
const FIELD_MAX = 300;

/** The fetch may stop reading here: the head is over. */
export function headEnded(body: Buffer): boolean {
  return body.includes("</head>") || body.includes("</HEAD>") || body.includes("<body") || body.includes("<BODY");
}

/** The page's text, in the charset its header or its head names (UTF-8 when neither does, or the name is unknown). */
export function decodeHtml(body: Buffer, headerCharset?: string): string {
  const sniff = body.subarray(0, 2048).toString("latin1");
  const named = headerCharset
    ?? /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(sniff)?.[1];
  try { return new TextDecoder(named ?? "utf-8").decode(body); } catch { return new TextDecoder("utf-8").decode(body); }
}

export function readPageMeta(html: string, pageUrl: string): PageMeta {
  const head = html.slice(0, Math.max(0, html.search(/<\/head\s*>/i)) || html.length);
  const tags = new Map<string, string>();
  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const key = (attrs.get("property") ?? attrs.get("name") ?? attrs.get("itemprop"))?.toLowerCase();
    const content = attrs.get("content");
    if (key && content !== undefined && !tags.has(key)) tags.set(key, content);
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head)?.[1];
  const pick = (...keys: string[]) => keys.map((k) => clean(tags.get(k))).find(Boolean);
  const image = pick("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src", "image");
  return dropEmpty({
    title: pick("og:title", "twitter:title") ?? clean(titleTag && decodeEntities(titleTag)),
    description: pick("og:description", "twitter:description", "description"),
    siteName: pick("og:site_name", "application-name"),
    image: image ? absoluteHttp(image, pageUrl) : undefined,
    type: pick("og:type")?.toLowerCase(),
  });
}

function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    const name = m[1]?.toLowerCase();
    if (name !== undefined && !out.has(name)) out.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'" };
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8}|#39);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

/** One line, no control characters, at most FIELD_MAX code points. */
export function clean(text: string | undefined): string | undefined {
  if (!text) return undefined;
  // eslint-disable-next-line no-control-regex
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  const points = [...line];
  return points.length > FIELD_MAX ? `${points.slice(0, FIELD_MAX - 1).join("")}…` : line;
}

function absoluteHttp(value: string, base: string): string | undefined {
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch { return undefined; }
}

/** `value` without its undefined and empty-string fields. */
export function dropEmpty<const T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== "")) as T;
}
