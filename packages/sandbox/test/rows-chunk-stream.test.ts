// A stored part read back as the mailbox serves it: one chunk read at a time as the reader asks,
// and a chunk gone part-way an error the reader sees, never a part handed over short.
import { describe, expect, it } from "@effect/vitest";
import { chunkStream } from "../src/JobRunnerRows.ts";

describe("a stored part's stream", () => {
  it("reads each chunk only when asked, in order, then ends", async () => {
    const asked: Array<number> = [];
    const stream = chunkStream([0, 1], async (seq) => {
      asked.push(seq);
      return new Uint8Array([seq + 1]);
    });
    const reader = stream.getReader();
    expect(asked).toEqual([]);
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    expect((await reader.read()).value).toEqual(new Uint8Array([2]));
    expect((await reader.read()).done).toBe(true);
    expect(asked).toEqual([0, 1]);
  });

  it("errors when a chunk is gone part-way, after what came before it", async () => {
    const stream = chunkStream([0, 1, 2], async (seq) =>
      seq === 1 ? undefined : new Uint8Array([7]).buffer,
    );
    const reader = stream.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([7]));
    await expect(reader.read()).rejects.toThrow("a chunk of the part is gone");
  });
});
