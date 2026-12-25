// The network a request came from, as one caller for a limiter: an IPv4 address whole, an IPv6
// address by its /64.
//
// Why a /64: it is the smallest network IPv6 hands an end site. Stateless address
// autoconfiguration needs a 64-bit interface identifier (RFC 4291, RFC 7421), so a home, a phone or
// a server's LAN is given at least a /64, and any one client on it may take as many of its 2^64
// addresses as it likes. A count by address would count each anew; a count by /64 counts the
// client once. Coarser (a /56 or a /48, which many providers also give one customer) would join
// separate customers of a provider that hands out /64s into one count. A client given a /48 can
// still spread itself over 65,536 /64s: what bounds them is GitHub's own limit, per location.
//
// An IPv4 address is one count: an office or a carrier's NAT behind one is one network, as it is
// to every other service. An IPv6 address that maps an IPv4 one (`::ffff:a.b.c.d`) is that IPv4
// address.

/** `address`'s network, canonical: `v4:a.b.c.d` or `v6:x:x:x:x/64`; `undefined` if no address. */
export const networkOf = (address: string): string | undefined => {
  // A zone (`fe80::1%eth0`) names an interface of the host, not part of the address.
  const bare = address.trim().split("%")[0] ?? "";
  const v4 = ipv4(bare);
  if (v4 !== undefined) return `v4:${v4.join(".")}`;
  const v6 = ipv6(bare);
  if (v6 === undefined) return undefined;
  // `::ffff:0:0/96`: an IPv4 address carried in IPv6.
  if (v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) {
    const [hi = 0, lo = 0] = [v6[6], v6[7]];
    return `v4:${[hi >> 8, hi & 255, lo >> 8, lo & 255].join(".")}`;
  }
  return `v6:${v6
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}/64`;
};

/** `s` as four octets, written as IPv4 writes them (no leading zeros), else `undefined`. */
const ipv4 = (s: string): Array<number> | undefined => {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  const octets: Array<number> = [];
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    octets.push(n);
  }
  return octets;
};

/** `s` as eight 16-bit groups, `::` and an IPv4 tail allowed, else `undefined`. */
const ipv6 = (s: string): Array<number> | undefined => {
  if (!s.includes(":")) return undefined;
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string, last: boolean): Array<number> | undefined => {
    if (part === "") return [];
    const out: Array<number> = [];
    const pieces = part.split(":");
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i] ?? "";
      if (last && i === pieces.length - 1 && p.includes(".")) {
        const v4 = ipv4(p);
        if (v4 === undefined) return undefined;
        out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return undefined;
      out.push(Number.parseInt(p, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const all = groupsOf(s, true);
    return all !== undefined && all.length === 8 ? all : undefined;
  }
  const head = groupsOf(halves[0] ?? "", false);
  const tail = groupsOf(halves[1] ?? "", true);
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  // `::` stands for at least one group of zeros.
  if (missing < 1) return undefined;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
};
