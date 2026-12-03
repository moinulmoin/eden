import { BlockList, isIP } from "node:net";

const registries = new Set([
  "github.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
]);

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const excluded = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3ffe::", 16],
  ["3fff::", 20],
]) {
  excluded.addSubnet(address, bits, isIP(address) === 4 ? "ipv4" : "ipv6");
}

export function connectHostname(policy, authority) {
  const separator = authority.lastIndexOf(":");
  if (separator < 1 || !/^[0-9]+$/u.test(authority.slice(separator + 1))) return undefined;
  if (authority.slice(separator + 1) !== "443") return null;
  const host = authority.slice(0, separator);
  if (isIP(host) || (host.startsWith("[") && host.endsWith("]") && isIP(host.slice(1, -1)))) {
    return null;
  }
  if (!/^[a-zA-Z0-9.-]{1,253}$/u.test(host)) return undefined;
  const name = host.toLowerCase();
  const labels = name.split(".");
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) {
    return undefined;
  }
  if (labels.length < 2 || !/^[a-z]/u.test(labels.at(-1))) return null;
  if (policy !== "public" && (policy !== "registries" || !registries.has(name))) return null;
  return name;
}

export async function resolveDestination(resolver, name, isPending) {
  async function query(method) {
    try {
      return await resolver[method](name + ".");
    } catch (error) {
      if (error.code === "ENODATA") return [];
      if (error.code === "ETIMEOUT") return null;
      throw error;
    }
  }

  let v4 = null, v6 = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    [v4, v6] = await Promise.all([v4 ?? query("resolve4"), v6 ?? query("resolve6")]);
    if ((v4?.length ?? 0) + (v6?.length ?? 0) > 64) return null;
    if (v4?.some((address) => isIP(address) !== 4 || excluded.check(address))) return null;
    if (v6?.some((address) =>
      isIP(address) !== 6 || address.includes("%") || !globalV6.check(address, "ipv6") ||
      excluded.check(address, "ipv6"),
    )) return null;
    if (v4 && v6) {
      if (v4.length) return { host: v4[0], family: 4 };
      if (v6.length) return { host: v6[0], family: 6 };
      return null;
    }
    if (!isPending()) return null;
  }
  throw new Error("DNS lookup timed out");
}
