// JSON as `serde_json::Value` writes it, which the Rust's MCP answers are: without its
// `preserve_order` feature a `Value`'s object is a `BTreeMap`, so its keys come out sorted by
// their UTF-8 bytes. Written by hand, as a JavaScript object puts integer-like keys first.

const compareBytes = (a: string, b: string): number => {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i] as number) - (y[i] as number);
    if (d !== 0) return d;
  }
  return x.length - y.length;
};

/** The object's keys, in the order a `serde_json::Map` iterates them. */
export const keysOf = (value: object): ReadonlyArray<string> =>
  Object.keys(value).sort(compareBytes);

/** `value` as `serde_json::to_string(&Value)` writes it. */
export const stringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stringify).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = keysOf(record)
      .filter((k) => record[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stringify(record[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};
