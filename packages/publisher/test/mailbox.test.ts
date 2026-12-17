// The Publisher's mailbox: a spec that is not exactly one, or past its bound, is refused; the
// bundle's parts are held to their bound and to the job's hashes; every post must be taken.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_BUNDLE_BYTES, Publisher } from "@mergeloop/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Mailbox } from "../src/index.ts";
import { scratch } from "./support.ts";

const REMOTE = "http://job.mergeloop.internal/jobs/self";

let s: ReturnType<typeof scratch>;
beforeEach(() => {
  s = scratch();
});
afterEach(() => s.done());

const answering = (answer: (url: string, init?: RequestInit) => Response) =>
  (async (url: string, init?: RequestInit) => answer(url, init)) as unknown as typeof fetch;
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("the spec", () => {
  it("is refused unless it decodes as one, or past its bound", async () => {
    const send = (body: string) => answering(() => new Response(body));
    await expect(Mailbox.mailbox(REMOTE, send('{"phase":"push"}')).spec()).rejects.toThrow(
      "the spec: the spec's fields",
    );
    await expect(
      Mailbox.mailbox(REMOTE, send("x".repeat(Publisher.SPEC_MAX + 1))).spec(),
    ).rejects.toThrow(`past ${Publisher.SPEC_MAX} bytes`);
    await expect(
      Mailbox.mailbox(
        REMOTE,
        answering(() => new Response("{}", { status: 410 })),
      ).spec(),
    ).rejects.toThrow("GET spec: 410");
  });
});

describe("the bundle", () => {
  it("is the parts in order, each the job's, all within the bound", async () => {
    const parts = [Buffer.from("one"), Buffer.from("two")];
    const send = answering(
      (url) => new Response(parts[Number(url.split("/").at(-1))] as Uint8Array),
    );
    const box = Mailbox.mailbox(REMOTE, send);
    const path = join(s.dir, "b");
    await box.bundle(parts.map(hash), path);
    expect(readFileSync(path, "utf8")).toBe("onetwo");
    await expect(box.bundle(parts.map(hash), join(s.dir, "c"), 5)).rejects.toThrow(
      "come to over 5 bytes",
    );
    await expect(box.bundle([hash(parts[1] as Uint8Array)], join(s.dir, "d"))).rejects.toThrow(
      "part 0 is not the one the job committed",
    );
    const gone = Mailbox.mailbox(
      REMOTE,
      answering(() => new Response("", { status: 404 })),
    );
    await expect(gone.bundle(["a".repeat(64)], join(s.dir, "e"))).rejects.toThrow(
      "GET bundle part 0: 404",
    );
    expect(MAX_BUNDLE_BYTES).toBe(200 * 1024 * 1024);
  });
});

describe("a post", () => {
  it("sends the report as `result.json`, and fails unless the mailbox takes it", async () => {
    const seen: Array<[string, string]> = [];
    const ok = answering((url, init) => {
      seen.push([url, String(init?.body)]);
      return new Response(null, { status: 204 });
    });
    await Mailbox.mailbox(REMOTE, ok).report({ _tag: "Pushed" });
    expect(seen).toEqual([[`${REMOTE}/files/result.json`, '{"_tag":"Pushed"}']]);
    const refused = answering(() => new Response("", { status: 409 }));
    await expect(Mailbox.mailbox(REMOTE, refused).done()).rejects.toThrow("POST done: 409");
  });
});

describe("every request", () => {
  it("follows no redirect, and reads an answer within its bound", async () => {
    const seen: Array<RequestInit | undefined> = [];
    const send = answering((url, init) => {
      seen.push(init);
      if (url.endsWith("/spec")) return new Response("{}");
      if (url.includes("/bundle/")) return new Response("x");
      return new Response("y".repeat(64 * 1024 + 1));
    });
    const box = Mailbox.mailbox(REMOTE, send);
    await box.spec().catch(() => {});
    await box.bundle([hash(Buffer.from("x"))], join(s.dir, "b"));
    await expect(box.fetched()).rejects.toThrow("past 65536 bytes");
    expect(seen.map((i) => i?.redirect)).toEqual(["manual", "manual", "manual"]);
  });
});
