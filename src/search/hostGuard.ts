/**
 * Addresses that only exist on this machine or its own network. Search code reads pages that came
 * from the open web (feeds, web search), and such a page must never make the app talk to its own
 * network, so every request and every redirect hop is checked with `isPrivateHost` first.
 */

const PRIVATE_NAME_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".intranet", ".private", ".home.arpa"];

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** The eight 16-bit groups of an IPv6 address as `new URL` writes it (hex groups, one optional `::`). Null when unparsable. */
function ipv6Groups(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":").map((group) => (/^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN));
    return groups.some(Number.isNaN) ? null : groups;
  };
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? null : [...head, ...Array<number>(fill).fill(0), ...tail];
}

function isPrivateIpv6(address: string): boolean {
  const groups = ipv6Groups(address);
  // An address that cannot be read is not trusted.
  if (groups === null) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  if (groups.every((group) => group === 0) || (groups.slice(0, 7).every((group) => group === 0) && g7 === 1)) return true;
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true;
  const embedded = (hi: number, lo: number): boolean => isPrivateIpv4(hi >> 8, hi & 0xff) || (hi === 0 && lo === 0);
  // ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible) and 64:ff9b::/96 (NAT64) carry an IPv4 address in the last 32 bits.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) return embedded(g6, g7);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return embedded(g6, g7);
  // 6to4 (2002::/16) carries it right after the prefix.
  if (g0 === 0x2002) return embedded(g1, g2);
  return false;
}

/**
 * True for loopback, private ranges, link-local, an IPv6 equivalent, `localhost`, and names with no
 * public suffix. `new URL` has already turned decimal, hex and octal IPv4 spellings into dotted form,
 * so they are caught here too. The check looks at the name only: a public name that resolves to a
 * private address is not caught.
 */
export function isPrivateHost(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "") return true;
  if (host.startsWith("[")) return isPrivateIpv6(host.slice(1, -1));
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return isPrivateIpv4(Number(v4[1]), Number(v4[2]));
  if (!host.includes(".")) return true;
  return PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
