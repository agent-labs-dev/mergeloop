// What a front takes, by its type: any kind of request whole, without its requester; a job named
// by its ids, without its requester. Each `@ts-expect-error` below fails the typecheck if its line
// ever compiles.
import { describe, expect, it } from "@effect/vitest";
import type * as D from "../src/delivered.ts";
import type * as F from "../src/front.ts";
import { requestOf } from "./support/request.ts";

describe("what a front takes, by its type", () => {
  it("takes each kind of request whole, and none with its requester or missing its parts", () => {
    const { requesterTag: _r, ...review } = requestOf("review");
    if (review.task !== "review") throw new Error("not a review");
    const typed = (start: (r: F.Asked) => void) => {
      start(review);
      const { params: _p, ...bare } = review;
      // @ts-expect-error a review is asked with its params
      start(bare);
      // @ts-expect-error a request is asked without its requester, which the front binds
      start({ ...review, requesterTag: "review" });
    };
    expect(typeof typed).toBe("function");
  });

  it("names a job by its ids, never by a who held whole", () => {
    const who: D.Who = { requesterTag: "review", installationId: 1, repoId: 2, requesterId: "3" };
    const typed = (status: (job: F.JobOf) => void) => {
      status({ installationId: 1, repoId: 2, requesterId: "3" });
      // @ts-expect-error a who carries its requester, which a job's name does not
      status(who);
    };
    expect(typeof typed).toBe("function");
  });
});
