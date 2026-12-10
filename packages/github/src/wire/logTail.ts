// The end of a GitHub Actions job log, kept as the log streams in: `log_tail` in
// `crates/github/src/checks.rs`, which reads the whole log first. The tail is the last
// `LOG_TAIL_BYTES` up to the end of the line of the last `##[error]`, so only that much, and the
// tail as of the last error seen, is ever held: never the whole log.
import { Str } from "@mergeloop/core";

/** How much of a failed job's log the fix agent gets: its end, where the error is. */
export const LOG_TAIL_BYTES = 32 * 1024;

const MARK = new TextEncoder().encode("##[error]");
/** KMP's failure function of `MARK`, for a match across chunks. */
const FAIL = (() => {
  const f = new Array<number>(MARK.length).fill(0);
  for (let i = 1, k = 0; i < MARK.length; i++) {
    while (k > 0 && MARK[i] !== MARK[k]) k = f[k - 1] ?? 0;
    if (MARK[i] === MARK[k]) k++;
    f[i] = k;
  }
  return f;
})();

const NEWLINE = 0x0a;

/** The last `LOG_TAIL_BYTES` bytes of what was pushed. */
class Window {
  private buf = new Uint8Array(LOG_TAIL_BYTES * 2);
  private len = 0;
  /** Bytes pushed in all. */
  total = 0;

  push(bytes: Uint8Array): void {
    this.total += bytes.length;
    const keep =
      bytes.length > LOG_TAIL_BYTES ? bytes.subarray(bytes.length - LOG_TAIL_BYTES) : bytes;
    if (this.len + keep.length > this.buf.length) {
      const drop = this.len + keep.length - LOG_TAIL_BYTES;
      this.buf.copyWithin(0, Math.min(drop, this.len), this.len);
      this.len -= Math.min(drop, this.len);
    }
    this.buf.set(keep, this.len);
    this.len += keep.length;
  }

  /** The last bytes pushed, up to `LOG_TAIL_BYTES`. */
  last(): Uint8Array {
    return this.buf.slice(Math.max(0, this.len - LOG_TAIL_BYTES), this.len);
  }
}

/** A tail: its bytes, and whether the log went on before them. */
interface Cut {
  readonly bytes: Uint8Array;
  readonly cut: boolean;
}

/** Takes a log in chunks, and gives its tail. */
export class LogTail {
  private readonly window = new Window();
  /** Matched bytes of `MARK`, across chunks. */
  private matched = 0;
  private lineHasError = false;
  /** The tail up to the end of the last line with an error. */
  private atError: Cut | undefined;

  push(chunk: Uint8Array): void {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i] as number;
      if (b === NEWLINE) {
        this.window.push(chunk.subarray(start, i));
        this.endLine();
        this.window.push(chunk.subarray(i, i + 1));
        start = i + 1;
        continue;
      }
      while (this.matched > 0 && b !== MARK[this.matched]) {
        this.matched = FAIL[this.matched - 1] ?? 0;
      }
      if (b === MARK[this.matched]) this.matched++;
      if (this.matched === MARK.length) {
        this.lineHasError = true;
        this.matched = FAIL[this.matched - 1] ?? 0;
      }
    }
    this.window.push(chunk.subarray(start));
  }

  private endLine(): void {
    if (this.lineHasError) {
      this.atError = { bytes: this.window.last(), cut: this.window.total > LOG_TAIL_BYTES };
    }
    this.lineHasError = false;
    this.matched = 0;
  }

  /** How many bytes the log had. */
  get length(): number {
    return this.window.total;
  }

  /** The tail, without the timestamps GitHub Actions puts before each line. */
  finish(): string {
    this.endLine();
    const { bytes, cut } = this.atError ?? {
      bytes: this.window.last(),
      cut: this.window.total > LOG_TAIL_BYTES,
    };
    return tailText(bytes, cut);
  }
}

const decoder = () => new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** The tail as text: from a char and a line start when the log went on before it. */
const tailText = (bytes: Uint8Array, cut: boolean): string => {
  let from = 0;
  if (cut) {
    // Rust's `is_char_boundary`: skip UTF-8 continuation bytes.
    while (from < bytes.length && ((bytes[from] as number) & 0xc0) === 0x80) from++;
    const nl = bytes.indexOf(NEWLINE, from);
    if (nl >= 0) from = nl + 1;
  }
  const text = decoder().decode(bytes.subarray(from));
  return Str.lines(text)
    .map((l) => {
      const space = l.indexOf(" ");
      if (space < 0) return l;
      const stamp = l.slice(0, space);
      return Str.utf8Len(stamp) >= 20 && stamp.endsWith("Z") && Str.utf8(stamp)[4] === 0x2d
        ? l.slice(space + 1)
        : l;
    })
    .join("\n");
};

/** `log_tail` of a whole log, for a log already in memory. */
export const logTail = (log: string): string => {
  const tail = new LogTail();
  tail.push(new TextEncoder().encode(log));
  return tail.finish();
};
