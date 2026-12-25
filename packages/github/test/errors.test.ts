import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  describeRateLimited,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  remaining,
} from "../src/errors.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

describe("errors", () => {
  // Not in the Rust suite: `RateLimited`'s `remaining` and `Display`, as of a given now.
  it("aRateLimitSaysWhenItResets", () => {
    const limited = new GitHubRateLimited({ until: at("2026-12-08T13:05:09.500Z") });
    const now = at("2026-12-08T13:00:00Z");
    expect(remaining(limited, now)).toBe(309_500);
    expect(describeRateLimited(limited, now)).toBe(
      "GitHub's API rate limit is used up: it resets at 13:05:09Z, in 6 min",
    );
    // Past its reset: nothing left, and still at least a minute said.
    const later = at("2026-12-08T14:00:00Z");
    expect(remaining(limited, later)).toBe(0);
    expect(describeRateLimited(limited, later)).toBe(
      "GitHub's API rate limit is used up: it resets at 13:05:09Z, in 1 min",
    );
  });

  // Not in the Rust suite: the loop tells the failures apart by tag.
  it.effect("failuresAreToldApartByTag", () =>
    Effect.gen(function* () {
      const failing = (e: GitHubRateLimited | GitHubNotFound | GitHubFailed) => Effect.fail(e);
      const told = (e: GitHubRateLimited | GitHubNotFound | GitHubFailed) =>
        failing(e).pipe(
          Effect.catchTags({
            GitHubRateLimited: () => Effect.succeed("wait"),
            GitHubNotFound: (n) => Effect.succeed(`gone: ${n.what}`),
            GitHubFailed: (f) => Effect.succeed(`failed: ${f.reason}`),
          }),
        );
      expect(yield* told(new GitHubRateLimited({ until: at("2026-12-08T00:00:00Z") }))).toBe(
        "wait",
      );
      expect(yield* told(new GitHubNotFound({ what: "pull 7" }))).toBe("gone: pull 7");
      expect(yield* told(new GitHubFailed({ reason: "502" }))).toBe("failed: 502");
    }),
  );
});
