// The job's side of its mailbox, as the gate's row for a JobBox allows and as the Rust's
// `remote.rs` does it: its spec from `GET <remote>/spec`; each output file there is, in
// `OUTPUT_FILES`' order, as parts of `CHUNK_BYTES` (all but the last full) to
// `POST <remote>/files/<name>`, each with its length declared and read from disk as it goes; then
// `POST <remote>/done`.
//
// Differs from the Rust on purpose: only a regular file is uploaded, and a pipe, a directory or a
// link under an output's name fails the upload rather than blocking on it; a redirect is never
// followed (`redirect: "manual"`), where the Rust's client follows it. Each request is bounded by
// the runtime's own timeouts (Node's fetch: 10 s to connect, 300 s for the headers and between
// body chunks), where the Rust's has none.
import { type FileHandle, lstat } from "node:fs/promises";
import { join } from "node:path";
import { JobSpec, OUTPUT_FILES } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import { openRegular } from "./job.ts";

/** The most one part carries, as the mailbox takes it. */
export const CHUNK_BYTES = 16 * 1024 * 1024;

/** The mailbox failed, or answered other than it may. */
export class MailboxFailed extends Error {}

/** Lets an answer's body go: the mailbox's answers carry nothing the job reads but the spec. */
const drop = (res: Response) => res.body?.cancel().catch(() => {});

/** The job's spec, decoded as the job reads it. */
export const fetchSpec = async (remote: string, send: typeof fetch = fetch): Promise<JobSpec> => {
  const res = await send(`${remote}/spec`, { redirect: "manual" });
  if (!res.ok) {
    await drop(res);
    throw new MailboxFailed(`fetch the job spec: ${res.status}`);
  }
  const text = await res.text();
  try {
    return Schema.decodeUnknownSync(JobSpec)(JSON.parse(text));
  } catch {
    throw new MailboxFailed("bad job spec");
  }
};

/** Fills `buf` from `fh` where it is: short only at the file's end. */
export const fill = async (fh: Pick<FileHandle, "read">, buf: Buffer): Promise<number> => {
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await fh.read(buf, got, buf.length - got, null);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got;
};

/** Uploads the output in `out`, then says the job is done. */
export const upload = async (
  remote: string,
  out: string,
  chunk = CHUNK_BYTES,
  send: typeof fetch = fetch,
): Promise<void> => {
  const post = async (path: string, body: Uint8Array, what: string) => {
    const res = await send(`${remote}/${path}`, { method: "POST", body, redirect: "manual" });
    await drop(res);
    if (!res.ok) throw new MailboxFailed(`${what}: ${res.status}`);
  };
  const buf = Buffer.allocUnsafe(chunk);
  for (const name of OUTPUT_FILES) {
    const path = join(out, name);
    // Only a file not there is skipped; anything else not a regular file fails the upload.
    try {
      if ((await lstat(path)).isSymbolicLink())
        throw new MailboxFailed(`upload ${name}: not a regular file`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    const fh: FileHandle | undefined = await openRegular(path);
    if (fh === undefined) throw new MailboxFailed(`upload ${name}: not a regular file`);
    try {
      // Each part full but the last, as the Rust's `chunks`: an empty file sends none.
      for (;;) {
        const got = await fill(fh, buf);
        if (got === 0) break;
        await post(`files/${name}`, buf.subarray(0, got), `upload ${name}`);
      }
    } finally {
      // A close that fails changes nothing of what was sent.
      await fh.close().catch(() => undefined);
    }
  }
  await post("done", new Uint8Array(), "report the job done");
};
