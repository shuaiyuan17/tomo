import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { BlockList, isIP, isIPv4 } from "node:net";

/**
 * Does a URL lead to this machine? For a `localhost`-off group's web tools,
 * which the sandbox does not hold. Names are resolved; an unresolvable one
 * counts as local. DNS changes before the fetch and redirects are not caught here.
 */
const LOCAL = new BlockList();
LOCAL.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL.addSubnet("0.0.0.0", 8, "ipv4");
LOCAL.addSubnet("169.254.0.0", 16, "ipv4");
LOCAL.addAddress("::1", "ipv6");
LOCAL.addAddress("::", "ipv6");
LOCAL.addSubnet("fe80::", 10, "ipv6");

function isLocalAddress(address: string): boolean {
  const bare = address.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(bare);
  if (mapped) {
    const n = mapped[2] === undefined ? undefined : (parseInt(mapped[2], 16) << 16 | parseInt(mapped[3]!, 16)) >>> 0;
    return isLocalAddress(n === undefined ? mapped[1]! : [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255].join("."));
  }
  if (LOCAL.check(bare, isIPv4(bare) ? "ipv4" : "ipv6")) return true;
  return Object.values(networkInterfaces()).flat().some((i) => i?.address.replace(/%.*$/, "").toLowerCase() === bare);
}

export async function leadsToThisMachine(url: unknown, resolve: (host: string) => Promise<string[]> = addressesOf): Promise<boolean> {
  let host: string;
  try {
    const text = String(url).trim();
    host = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]*:\d/.test(text) ? text : `https://${text}`).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  } catch {
    return true;
  }
  if (host === "") return true;
  if (isIP(host)) return isLocalAddress(host);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  try {
    const addresses = await resolve(host);
    return addresses.length === 0 || addresses.some(isLocalAddress);
  } catch {
    return true;
  }
}

async function addressesOf(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((a) => a.address);
}
