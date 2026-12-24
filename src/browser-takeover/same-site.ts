import { parse } from "tldts";

/** The registrable domain ("apple.com", "a.co.uk", "a.github.io"); undefined for an IP, a single name, a public suffix itself, or a suffix the list does not have. */
function rootDomain(url: URL): string | undefined {
  // The private section counts: on github.io or pages.dev each name belongs to someone else.
  const parsed = parse(url.hostname, { allowPrivateDomains: true });
  return (parsed.isIcann || parsed.isPrivate) && parsed.domain ? parsed.domain : undefined;
}

/**
 * Whether going from `from` to `to` stays on the same site, so a takeover goes
 * on without asking: one registrable domain by the Public Suffix List, and not
 * from https down to http. Ports are not compared: a domain's ports are its
 * owner's (cookies ignore them too). What has no registrable domain is the
 * same only as the same origin.
 */
export function sameSite(from: string, to: string): boolean {
  let a: URL, b: URL;
  try { a = new URL(from); b = new URL(to); } catch { return false; }
  const web = (url: URL) => url.protocol === "https:" || url.protocol === "http:";
  if (!web(a) || !web(b)) return false;
  if (a.origin === b.origin) return true;
  if (a.protocol === "https:" && b.protocol === "http:") return false;
  const root = rootDomain(a);
  return root !== undefined && root === rootDomain(b);
}
