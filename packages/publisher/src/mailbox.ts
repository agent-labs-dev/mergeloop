// The Publisher's side of its mailbox, as the gate's rows for it allow: its spec in
// (`GET <remote>/spec`), `fetched` once it has fetched, its report as `result.json`, then `done`;
// and the job's bundle, read part by part from the artifacts' host.
//
// The spec is read within `Publisher.SPEC_MAX` and decoded strictly; a part is streamed to disk,
// hashed as it comes, held to the bundle's bound across all parts, and must hash to what the spec
// names for it.
import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { MAX_BUNDLE_BYTES, Publisher } from "@mergeloop/protocol";

/** Where the job's bundle parts are served, `GET /jobs/self/bundle/<n>` (the gate's row P5). */
export const ARTIFACTS = "http://artifacts.mergeloop.internal/jobs/self/bundle";

/** The mailbox failed, or answered other than it may. */
export class MailboxFailed extends Error {}

/** A body read within `max` bytes, as text. */
const text = async (res: Response, what: string, max: number): Promise<string> => {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const parts: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new MailboxFailed(`${what}: past ${max} bytes`);
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString("utf8");
};

export interface Mailbox {
  readonly spec: () => Promise<Publisher.PublisherSpec>;
  readonly fetched: () => Promise<void>;
  /**
   * Writes the bundle's parts to `path`, each checked against `hashes`, in order, all of them
   * within `max` bytes (`MAX_BUNDLE_BYTES` by default).
   */
  readonly bundle: (hashes: ReadonlyArray<string>, path: string, max?: number) => Promise<void>;
  readonly report: (
    report: Publisher.PrepareReport | Publisher.PublishReport | Publisher.PushReport,
  ) => Promise<void>;
  readonly done: () => Promise<void>;
}

/** The mailbox at `remote`, through `send` (`fetch` by default). */
export const mailbox = (remote: string, send: typeof fetch = fetch): Mailbox => {
  const post = async (path: string, body: string) => {
    const res = await send(`${remote}/${path}`, { method: "POST", body, redirect: "manual" });
    await text(res, `POST ${path}`, 64 * 1024);
    if (!res.ok) throw new MailboxFailed(`POST ${path}: ${res.status}`);
  };
  return {
    spec: async () => {
      const res = await send(`${remote}/spec`, { redirect: "manual" });
      const body = await text(res, "GET spec", Publisher.SPEC_MAX);
      if (!res.ok) throw new MailboxFailed(`GET spec: ${res.status}`);
      const decoded = Publisher.decodeSpec(body);
      if (decoded._tag === "Invalid") throw new MailboxFailed(`the spec: ${decoded.reason}`);
      return decoded.value;
    },
    fetched: () => post("fetched", ""),
    bundle: async (hashes, path, max = MAX_BUNDLE_BYTES) => {
      const fd = openSync(path, "wx");
      let total = 0;
      try {
        for (const [i, want] of hashes.entries()) {
          const res = await send(`${ARTIFACTS}/${i}`, { redirect: "manual" });
          const reader = res.body?.getReader();
          if (!res.ok || reader === undefined) {
            await reader?.cancel().catch(() => {});
            throw new MailboxFailed(`GET bundle part ${i}: ${res.status}`);
          }
          const hash = createHash("sha256");
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.length;
              if (total > max)
                throw new MailboxFailed(`the bundle's parts come to over ${max} bytes`);
              hash.update(value);
              writeSync(fd, value);
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
          if (hash.digest("hex") !== want)
            throw new MailboxFailed(`the bundle's part ${i} is not the one the job committed`);
        }
      } finally {
        closeSync(fd);
      }
    },
    report: (report) => post("files/result.json", Publisher.encodeReport(report)),
    done: () => post("done", ""),
  };
};
