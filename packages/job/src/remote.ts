// The job's side of its mailbox, as the gate's row for a JobBox allows and as the Rust's
// `remote.rs` does it: its spec from `GET <remote>/spec`; each output file there is, in
// `OUTPUT_FILES`' order, as parts of at most `CHUNK_BYTES` to `POST <remote>/files/<name>`, each
// with its length declared and read from disk as it goes; then `POST <remote>/done`.
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { JobSpec, OUTPUT_FILES } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";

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
    let fh: FileHandle;
    try {
      fh = await open(join(out, name), "r");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    try {
      // An empty file sends no part, as the Rust's `chunks` gives none.
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, chunk, null);
        if (bytesRead === 0) break;
        await post(`files/${name}`, buf.subarray(0, bytesRead), `upload ${name}`);
      }
    } finally {
      await fh.close();
    }
  }
  await post("done", new Uint8Array(), "report the job done");
};
