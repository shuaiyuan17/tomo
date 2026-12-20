import { BlockList, isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/**
 * Which addresses a link preview may connect to: public unicast only. Every
 * range a request could use to reach this machine, the owner's network or a
 * cloud metadata service is refused, and so is every range that embeds an
 * IPv4 address a router may unwrap (NAT64, 6to4, Teredo). An address that
 * does not parse is refused.
 */
// Two lists: Node matches an IPv4 address against IPv6 rules too (as ::ffff:a.b.c.d),
// so one list holding ::ffff:0:0/96 would refuse every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT, and Tailscale's addresses
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) blocked4.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["::ffff:0:0", 96], // IPv4-mapped
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // local NAT64
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["3fff::", 20], // documentation
  ["2001:20::", 28], // ORCHIDv2
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) blocked6.addSubnet(net, prefix, "ipv6");

/**
 * The networks this machine is on, from its interfaces. A home network on
 * IPv6 has global addresses (the router's, every device's), which the
 * table above cannot know: they are refused here.
 */
export function networksOf(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): BlockList {
  const list = new BlockList();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const [net, prefix] = entry.cidr?.split("/") ?? [];
      const bits = Number(prefix);
      if (!net || !Number.isInteger(bits)) continue;
      const family = entry.family === "IPv4" ? "ipv4" : "ipv6";
      // A /0 interface prefix (some tunnels) would refuse everything: the address itself still is.
      if (bits === 0) list.addAddress(entry.address, family);
      else list.addSubnet(net.replace(/%.*/s, ""), bits, family);
    }
  }
  return list;
}

const LOCAL_TTL_MS = 60_000;
let local: { list: BlockList; until: number } | undefined;

function ownNetworks(): BlockList {
  const now = Date.now();
  if (!local || local.until <= now) local = { list: networksOf(networkInterfaces()), until: now + LOCAL_TTL_MS };
  return local.list;
}

/** An address a link preview may connect to. */
export function isPublicAddress(address: string, own: BlockList = ownNetworks()): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked4.check(address, "ipv4") && !own.check(address, "ipv4");
  if (family !== 6) return false;
  // Only global unicast (2000::/3) is public: everything else, IPv4-mapped included, is reserved or local.
  const first = Number.parseInt(address.split(":")[0] || "0", 16);
  if (!(first >= 0x2000 && first <= 0x3fff)) return false;
  return !blocked6.check(address, "ipv6") && !own.check(address, "ipv6");
}
