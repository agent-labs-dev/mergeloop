import { it } from "@effect/vitest";
import { RepoConfig } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { headersOf, OLD_CONFIG } from "./routes.ts";
import { app, INSTANCE, req } from "./support.ts";
import { passingTime, seed } from "./walk.ts";

for (const file of ["settings", "skill"] as const) {
  it.effect(`updateRepo hides GitHub's response body when the ${file} proposal fails`, () => {
    const marker = "PLANTED0github0private0diagnostic";
    const a = app({
      seed: {
        files: {
          ".mergeloop/mergeloop.yml": {
            text: file === "settings" ? OLD_CONFIG : RepoConfig.toYaml(INSTANCE, INSTANCE),
          },
        },
      },
    });
    let failed = false;
    a.repo.fault = (call) => {
      if (call.method !== "POST" || !call.path.endsWith("/git/blobs")) return undefined;
      failed = true;
      return [502, "", JSON.stringify({ message: marker })];
    };
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const response = yield* passingTime(
          a.fetch(
            req("POST", "/api/w/1/repos/o/r/update", {
              headers: headersOf("user"),
            }),
          ),
        );
        expect(failed).toBe(true);
        expect(response.status).toBe(file === "settings" ? 502 : 200);
        expect(response.text).not.toContain(marker);
      }),
    );
  });
}
