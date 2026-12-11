// `GitData.layer` is built from what the package exports: `Tokens` and an HTTP client.
import { expect, it } from "@effect/vitest";
import { GitData, Tokens } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { answeredBy, INSTALLATION_TOKEN, repo } from "./support/fake.ts";

it.effect("GitData can be built with the package's public installation dependencies", () =>
  Effect.gen(function* () {
    const { http, calls } = answeredBy(() => [201, "", '{"sha":"blob"}']);
    const layer = GitData.layer.pipe(
      Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
      Layer.provide(http),
    );
    const sha = yield* GitData.use((git) => git.createBlob(repo(), new Uint8Array([1]))).pipe(
      Effect.provide(layer),
    );
    expect(sha).toBe("blob");
    expect(calls.map((call) => call.path)).toEqual(["/repos/o/r/git/blobs"]);
  }),
);
