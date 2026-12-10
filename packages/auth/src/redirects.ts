// Where an MCP client may have its code sent: `redirect_allowed`, `hosted` and `loopback` of
// `crates/web/src/oauth.rs`. A program on this machine (RFC 8252), or an `https` site the consent
// page names.
//
// Differs on purpose from the Rust, which reads the URI with `http::Uri`: the browser follows the
// redirect with the WHATWG URL parser, so a URI is taken only when both readings agree on its
// host, and only with the characters RFC 3986 allows. `https://%65vil.example`, `0x7f.0.0.1`, a
// backslash, a space or a quote, each of which two parsers read two ways, are refused.

/** RFC 3986's characters: unreserved, reserved, and `%` before two hex digits. */
const URI_CHARS = /^(?:[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/;

interface Parsed {
  /** Lowercase. */
  readonly scheme: string;
  /** The whole authority: userinfo, host and port. */
  readonly authority: string;
  /** As written: brackets kept on an IPv6 literal, case kept. */
  readonly host: string;
}

/** An absolute URI with an authority, read strictly; `undefined` for anything else. */
const parse = (uri: string): Parsed | undefined => {
  if (!URI_CHARS.test(uri)) return undefined;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(uri);
  if (m === null) return undefined;
  const scheme = (m[1] as string).toLowerCase();
  const authority = m[2] as string;
  if (authority === "") return undefined;
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  let host: string;
  let port: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return undefined;
    host = hostPort.slice(0, close + 1);
    const rest = hostPort.slice(close + 1);
    if (rest !== "" && !rest.startsWith(":")) return undefined;
    port = rest === "" ? undefined : rest.slice(1);
  } else {
    const colon = hostPort.lastIndexOf(":");
    host = colon < 0 ? hostPort : hostPort.slice(0, colon);
    port = colon < 0 ? undefined : hostPort.slice(colon + 1);
  }
  if (port !== undefined && !(/^[0-9]{1,5}$/.test(port) && Number(port) <= 65535)) {
    return undefined;
  }
  // The browser's reading: the same scheme, and the same host.
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  if (url.protocol !== `${scheme}:` || url.hostname !== host.toLowerCase()) return undefined;
  return { scheme, authority, host };
};

/**
 * A host the consent page can name: a DNS name, letters, digits and hyphens in dot-separated
 * labels (an IDN in its `xn--` form), or an IPv6 literal. RFC 3986 lets a host hold `'`, `!`,
 * `$` and more, which a browser takes and no site's name holds.
 */
const DNS_OR_IPV6 = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+\.?$|^\[[0-9a-f:.]+\]$/;

/**
 * The host of an `https` redirect, lowercase, which the consent page names. None with a
 * fragment, which would hide the code from the site, with user info, which would hide the host
 * from the user, or with a host no site's name is. Differs on purpose: the Rust takes any host
 * `http::Uri` reads.
 */
export const hosted = (uri: string): string | undefined => {
  if (uri.includes("#")) return undefined;
  const p = parse(uri);
  if (p === undefined || p.scheme !== "https" || p.authority.includes("@")) return undefined;
  const host = p.host.toLowerCase();
  return DNS_OR_IPV6.test(host) ? host : undefined;
};

/** `http` to this machine: what a native app listens on. No fragment, which would hide the code. */
export const loopback = (uri: string): boolean => {
  if (uri.includes("#")) return false;
  const p = parse(uri);
  // User info hides where the code goes from whoever reads the URL: refused, as `hosted` does.
  // Differs on purpose: the Rust takes it here.
  return (
    p !== undefined &&
    !p.authority.includes("@") &&
    p.scheme === "http" &&
    (p.host === "127.0.0.1" || p.host === "localhost" || p.host === "[::1]")
  );
};

/** Where a client may have its code sent: a program on this machine, or a site. */
export const redirectAllowed = (uri: string): boolean => loopback(uri) || hosted(uri) !== undefined;
