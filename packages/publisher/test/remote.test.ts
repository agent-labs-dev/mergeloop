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
    const { send } = answering(409, `{"message":"no\u0000${"x".repeat(1000)}"}`);
    const failed = Remote.remote("o/r", send).createBlob(new Uint8Array([1]));
    await expect(failed).rejects.toThrow(Remote.RemoteFailed);
    await expect(failed).rejects.toThrow(/: 409 \{"message":"no\?x+$/);
    const message = await failed.catch((e: Error) => e.message);
    expect(message.length).toBeLessThan(300);
  });

  it("is refused, saying all GitHub said in printable text, on a 422 that is not its time-out", async () => {
    const said = `{"message":"Invalid\u0000 ${"x".repeat(1000)}"}`;
    const { send } = answering(422, said);
    const failed = Remote.remote("o/r", send).createBlob(new Uint8Array([1]));
    await expect(failed).rejects.toThrow(Remote.Refused);
    await expect(failed).rejects.toThrow(
      `POST /repos/o/r/git/blobs: 422 ${said.replace("\u0000", "?")}`,
    );
    // Its time-out on one entry is no lasting refusal.
    const timed = answering(422, JSON.stringify({ message: "timed out" }));
    await expect(Remote.remote("o/r", timed.send).createBlob(new Uint8Array([1]))).rejects.toThrow(
      Remote.RemoteFailed,
    );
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

/** A clock that records each wait and passes it at once. */
const clockAt = (deadline = Number.POSITIVE_INFINITY) => {
  let now = 1_000_000;
  const slept: Array<number> = [];
  return {
    slept,
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        slept.push(ms);
        now += ms;
      },
      deadline,
    },
  };
};

/** A `fetch` answering each request with the next of `answers`: a response, or a thrown error. */
const answers = (...list: Array<(() => Response) | Error>) => {
  let sent = 0;
  const send = (async () => {
    const next = list[Math.min(sent, list.length - 1)];
    sent += 1;
    if (next instanceof Error) throw next;
    return (next as () => Response)();
  }) as unknown as typeof fetch;
  return { send, sent: () => sent };
};
const made = () => new Response(JSON.stringify({ sha: SHA }), { status: 201 });
const status =
  (code: number, headers: Record<string, string> = {}, body = "{}") =>
  () =>
    new Response(body, { status: code, headers });

describe("a transient failure", () => {
  it("is sent again after a backoff from a second, doubling, as the Rust: network errors and 5xx", async () => {
    const { clock, slept } = clockAt();
    const a = answers(status(502), new TypeError("fetch failed"), status(503), made);
    expect(await Remote.remote("o/r", a.send, clock).createBlob(new Uint8Array([1]))).toBe(SHA);
    expect(slept).toEqual([1000, 2000, 4000]);
    expect(a.sent()).toBe(4);
  });

  it("fails once sent five times in all, as the Rust", async () => {
    const { clock, slept } = clockAt();
    const a = answers(status(500));
    await expect(
      Remote.remote("o/r", a.send, clock).createBlob(new Uint8Array([1])),
    ).rejects.toThrow("500 {}, 5 times");
    expect(a.sent()).toBe(Remote.ATTEMPTS);
    expect(slept).toEqual([1000, 2000, 4000, 8000]);
  });

  it("waits a rate limit as GitHub says, a minute when it says not, and no more than ten", async () => {
    for (const [answer, ms] of [
      [status(429, { "retry-after": "3" }), 3000],
      [status(429), 60_000],
      [status(403, {}, '{"message":"You have exceeded a secondary rate limit"}'), 60_000],
      [status(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1007" }), 7000],
    ] as const) {
      const { clock, slept } = clockAt();
      expect(
        await Remote.remote("o/r", answers(answer, made).send, clock).createBlob(
          new Uint8Array([1]),
        ),
      ).toBe(SHA);
      expect(slept).toEqual([ms]);
    }
    const { clock } = clockAt();
    await expect(
      Remote.remote(
        "o/r",
        answers(status(429, { "retry-after": "601" }), made).send,
        clock,
      ).createBlob(new Uint8Array([1])),
    ).rejects.toThrow("rate limited for 601s");
  });

  it("is not a refusal: a 4xx but a rate limit is GitHub's last word", async () => {
    for (const code of [400, 401, 403, 404, 422]) {
      const { clock, slept } = clockAt();
      const a = answers(status(code), made);
      await expect(
        Remote.remote("o/r", a.send, clock).createBlob(new Uint8Array([1])),
      ).rejects.toThrow(`: ${code}`);
      expect(a.sent()).toBe(1);
      expect(slept).toEqual([]);
    }
  });

  it("is never waited for past the phase's deadline", async () => {
    const { clock, slept } = clockAt(1_000_000 + 2500);
    const a = answers(status(502), status(502), made);
    await expect(
      Remote.remote("o/r", a.send, clock).createBlob(new Uint8Array([1])),
    ).rejects.toThrow("no time is left to try again");
    expect(slept).toEqual([1000]);
  });
});

describe("an answer's id", () => {
  it("is never all zeros", async () => {
    const { send } = answering(201, JSON.stringify({ sha: "0".repeat(40) }));
    await expect(Remote.remote("o/r", send).createBlob(new Uint8Array([1]))).rejects.toThrow(
      "no object id",
    );
  });
});
const T = "b".repeat(40);
const P = "c".repeat(40);

describe("a tree's and a commit's creation", () => {
  it("sends a tree as the base tree and its entries", async () => {
    const { seen, send } = answering(201, JSON.stringify({ sha: SHA, tree: [] }));
    const entries = [{ path: "a/b", mode: "100644", type: "blob", sha: null } as const];
    expect(await Remote.remote("o/r", send).createTree(T, entries)).toBe(SHA);
    expect(seen[0]?.url).toBe("https://api.github.com/repos/o/r/git/trees");
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({ base_tree: T, tree: entries });
  });

  it("sends a commit with no author or committer, and takes it only on the tree and parents asked for", async () => {
    const answer = (tree: string, parents: ReadonlyArray<string>) =>
      JSON.stringify({ sha: SHA, tree: { sha: tree }, parents: parents.map((p) => ({ sha: p })) });
    const good = answering(201, answer(T, [P]));
    expect(await Remote.remote("o/r", good.send).createCommit("m", T, [P])).toBe(SHA);
    expect(JSON.parse(String(good.seen[0]?.init.body))).toEqual({
      message: "m",
      tree: T,
      parents: [P],
    });
    for (const [tree, parents, why] of [
      [P, [P], "another tree"],
      [T, [T], "other parents"],
      [T, [P, T], "other parents"],
      [T, [], "other parents"],
    ] as const) {
      const { send } = answering(201, answer(tree, parents));
      await expect(Remote.remote("o/r", send).createCommit("m", T, [P])).rejects.toThrow(why);
    }
  });

  it("refuses a message past its bound before sending it, and reads the answer within the message's", async () => {
    const { seen, send } = answering(201, "{}");
    await expect(
      Remote.remote("o/r", send).createCommit("x".repeat(Remote.MESSAGE_MAX + 1), T, [P]),
    ).rejects.toThrow(`past ${Remote.MESSAGE_MAX} bytes`);
    expect(seen).toEqual([]);
    expect(Remote.commitAnswerMax("é")).toBe(Remote.ANSWER_MAX + 12);
    const long = answering(201, `{"sha":"${SHA}","pad":"${"x".repeat(Remote.ANSWER_MAX + 60)}"}`);
    await expect(
      Remote.remote("o/r", long.send).createCommit("0123456789", T, [P]),
    ).rejects.toThrow(`past ${Remote.commitAnswerMax("0123456789")} bytes`);
  });
});

describe("a tree's making", () => {
  it("asks nothing for no entries: it is the base tree, as the Rust", async () => {
    const { seen, send } = answering(201, JSON.stringify({ sha: SHA }));
    expect(await Remote.remote("o/r", send).createTree(T, [])).toBe(T);
    expect(seen).toEqual([]);
  });

  it("halves its entries when GitHub times out on them, each half on the tree before, and fails on any other refusal", async () => {
    const sent: Array<{ base: string; n: number }> = [];
    let made = 0;
    const send = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { base_tree: string; tree: Array<unknown> };
      sent.push({ base: body.base_tree, n: body.tree.length });
      if (body.tree.length > 1)
        return new Response(JSON.stringify({ message: "timed out" }), { status: 422 });
      made += 1;
      return new Response(JSON.stringify({ sha: String(made).repeat(40) }), { status: 201 });
    }) as unknown as typeof fetch;
    const entries = ["a", "b", "c"].map(
      (path) => ({ path, mode: "100644", type: "blob", sha: SHA }) as const,
    );
    expect(await Remote.remote("o/r", send).createTree(T, entries)).toBe("3".repeat(40));
    expect(sent).toEqual([
      { base: T, n: 3 },
      { base: T, n: 1 },
      { base: "1".repeat(40), n: 2 },
      { base: "1".repeat(40), n: 1 },
      { base: "2".repeat(40), n: 1 },
    ]);
    const one = answering(422, JSON.stringify({ message: "timed out" }));
    await expect(Remote.remote("o/r", one.send).createTree(T, entries.slice(0, 1))).rejects.toThrow(
      ": 422",
    );
    const other = answering(422, JSON.stringify({ message: "Invalid tree info" }));
    await expect(Remote.remote("o/r", other.send).createTree(T, entries)).rejects.toThrow(": 422");
    expect(other.seen).toHaveLength(1);
  });

  it("reads GitHub's answer within its bound", async () => {
    const { send } = answering(201, JSON.stringify({ sha: SHA, tree: "x".repeat(200) }));
    const entries = [{ path: "a", mode: "100644", type: "blob", sha: SHA } as const];
    await expect(
      Remote.remote("o/r", send, undefined, { treeAnswerMax: 100 }).createTree(T, entries),
    ).rejects.toThrow("an answer past 100 bytes");
    expect(Remote.TREE_ANSWER_MAX).toBe(32 * 1024 * 1024);
  });
});

describe("a commit's answer", () => {
  it("is a mismatch unless its parents are those asked for, one by one", async () => {
    const answer = (parents: ReadonlyArray<string>) =>
      JSON.stringify({ sha: SHA, tree: { sha: T }, parents: parents.map((p) => ({ sha: p })) });
    // A parent that is two ids joined passes a check of the lists joined: never this one.
    for (const parents of [[`${P},${T}`], [T, P], [P, T, P], [P]]) {
      const { send } = answering(201, answer(parents));
      await expect(Remote.remote("o/r", send).createCommit("m", T, [P, T])).rejects.toThrow(
        Remote.Mismatch,
      );
    }
    const { send } = answering(201, answer([P, T]));
    expect(await Remote.remote("o/r", send).createCommit("m", T, [P, T])).toBe(SHA);
  });
});
