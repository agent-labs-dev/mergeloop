import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { Tokens } from "../src/auth/Tokens.ts";
import { isBudgetExceeded } from "../src/errors.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { Reviewing } from "../src/Reviewing.ts";
import { appLayer } from "./support/app.ts";
import { INSTALLATION_TOKEN, repo, type Scripted, scripted } from "./support/fake.ts";

describe("the code owners' request budget", () => {
  for (const limit of [0, 1, 2]) {
    it.effect(`fails when the budget is spent after ${limit} requests`, () =>
      Effect.gen(function* () {
        const missing: Scripted = [
          200,
          "",
          JSON.stringify({
            data: {
              repository: {
                defaultBranchRef: { name: "main", target: { oid: "s", file: null } },
              },
            },
          }),
        ];
        const { http, calls } = scripted(Array.from({ length: limit }, () => missing));
        const layer = Reviewing.layer.pipe(
          Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
          Layer.provide(appLayer(http)),
          Layer.provide(http),
        );
        const result = yield* Reviewing.use((r) =>
          countRequests(r.codeOwners(repo()), { limit }),
        ).pipe(Effect.provide(layer), Effect.result);
        expect(calls).toHaveLength(limit);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) expect(isBudgetExceeded(result.failure)).toBe(true);
      }),
    );
  }
});
