// The Publisher's requests to GitHub: the object routes of the job's repository only, with no
// token of its own, and an answer read within its bound for the one id it names.
import { describe, expect, it } from "vitest";
import { Remote } from "../src/index.ts";

const SHA = "a".repeat(40);

/** A `fetch` that records each request and answers `status` with `body`. */
const answering = (status: number, body: string | null) => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const send = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { seen, send };
};

describe("a blob's creation", () => {
  it("posts its bytes as base64 to the job's repository, with no token and only the headers the gate keeps", async () => {
    const { seen, send } = answering(201, JSON.stringify({ sha: SHA, url: "x" }));
    const made = await Remote.remote("o/r", send).createBlob(new Uint8Array([0, 1, 2, 255]));
    expect(made).toBe(SHA);
    expect(seen).toHaveLength(1);
    const [{ url, init }] = seen as [{ url: string; init: RequestInit }];
    expect(url).toBe("https://api.github.com/repos/o/r/git/blobs");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(Object.keys(init.headers as Record<string, string>).sort()).toEqual([
      "accept",
      "content-type",
      "user-agent",
      "x-github-api-version",
    ]);
    expect(JSON.parse(String(init.body))).toEqual({ content: "AAEC/w==", encoding: "base64" });
  });

  it("fails on any status but 201, naming it and what GitHub said, cut to printable text", async () => {
    const { send } = answering(422, `{"message":"no\u0000${"x".repeat(1000)}"}`);
    const failed = Remote.remote("o/r", send).createBlob(new Uint8Array([1]));
    await expect(failed).rejects.toThrow(Remote.RemoteFailed);
    await expect(failed).rejects.toThrow(/: 422 \{"message":"no\?x+$/);
    const message = await failed.catch((e: Error) => e.message);
    expect(message.length).toBeLessThan(300);
  });

  it("refuses an answer past its bound, or one that names no object id", async () => {
    const big = answering(201, `{"sha":"${SHA}","pad":"${"x".repeat(Remote.ANSWER_MAX)}"}`);
    await expect(Remote.remote("o/r", big.send).createBlob(new Uint8Array([1]))).rejects.toThrow(
      `past ${Remote.ANSWER_MAX} bytes`,
    );
    for (const body of ["not json", '{"sha":"ABC"}', `{"sha":"${SHA}0"}`, "{}"]) {
      const { send } = answering(201, body);
      await expect(Remote.remote("o/r", send).createBlob(new Uint8Array([1]))).rejects.toThrow(
        Remote.RemoteFailed,
      );
    }
  });

  it("names no repository but one `owner/name`, checked as the gate checks it", () => {
    for (const repo of ["o", "o/r/x", "../r", "o/..", "o/.", "o r/x", "o/r?x", "-o/r", ".o/r", ""])
      expect(() => Remote.remote(repo)).toThrow(Remote.RemoteFailed);
    expect(() => Remote.remote("a-b/d_e.f")).not.toThrow();
  });
});
