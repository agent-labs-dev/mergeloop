// The App's JWT, RS256 over WebCrypto: `App::jwt` in `crates/github/src/app.rs`. GitHub hands out
// the App's key as PKCS#1 PEM (`BEGIN RSA PRIVATE KEY`); WebCrypto imports only PKCS#8, so a
// PKCS#1 key is wrapped in a PKCS#8 envelope first.

/** DER length octets. */
const derLength = (n: number): Array<number> => {
  if (n < 0x80) return [n];
  const bytes: Array<number> = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return [0x80 | bytes.length, ...bytes];
};

const der = (tag: number, content: Uint8Array): Uint8Array => {
  const len = derLength(content.length);
  const out = new Uint8Array(1 + len.length + content.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.length);
  return out;
};

const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** `AlgorithmIdentifier { rsaEncryption, NULL }`. */
const RSA_ALGORITHM = Uint8Array.of(
  0x30,
  0x0d,
  0x06,
  0x09,
  0x2a,
  0x86,
  0x48,
  0x86,
  0xf7,
  0x0d,
  0x01,
  0x01,
  0x01,
  0x05,
  0x00,
);

/** A PKCS#1 `RSAPrivateKey` as PKCS#8 `PrivateKeyInfo { 0, rsaEncryption, OCTET STRING }`. */
export const pkcs1ToPkcs8 = (pkcs1: Uint8Array): Uint8Array =>
  der(0x30, concat(Uint8Array.of(0x02, 0x01, 0x00), RSA_ALGORITHM, der(0x04, pkcs1)));

const fromBase64 = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

const base64Url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/**
 * The PKCS#8 DER of a PEM private key, PKCS#1 or PKCS#8. A message that never quotes the key:
 * it may be logged.
 */
export const pemToPkcs8 = (pem: string): Uint8Array => {
  const block = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(pem);
  if (block === null) throw new Error("not a PEM private key");
  const [, label, body = ""] = block;
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(body.replace(/\s+/g, ""));
  } catch {
    throw new Error("the PEM's body is not base64");
  }
  if (label === "RSA PRIVATE KEY") return pkcs1ToPkcs8(bytes);
  if (label === "PRIVATE KEY") return bytes;
  throw new Error(`a PEM of ${label}, not an RSA private key`);
};

/** WebCrypto's key, as the runtime's types name it. */
export type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export const importPrivateKey = (pem: string): Promise<Key> =>
  crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(pem) as Uint8Array<ArrayBuffer>,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

const utf8 = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

/**
 * The App's JWT as of `nowSecs`: issued a minute back, against clock drift, and valid 9 minutes,
 * under GitHub's 10. Header and claims as jsonwebtoken and serde_json write them.
 */
export const signJwt = async (key: Key, appId: number, nowSecs: number): Promise<string> => {
  const header = base64Url(utf8('{"typ":"JWT","alg":"RS256"}'));
  const claims = base64Url(
    utf8(JSON.stringify({ exp: nowSecs + 540, iat: nowSecs - 60, iss: String(appId) })),
  );
  const input = `${header}.${claims}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
};
