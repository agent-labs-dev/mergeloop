// A requester's completion helper must also finish a successful fix's publishing phase.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as D from "../src/delivered.ts";
import { type Real, realRunners, requestOf, toDone } from "../src/testing.ts";

describe("a requester's real fix runner", () => {
  it.effect("brings a successful fix to a told result", () =>
    Effect.gen(function* () {
      const w = realRunners();
      const request = requestOf("fix");
      w.programs.set(request.requesterId, {
        result: { outcome: { type: "done" }, events: [] },
      } as D.Handed);
      const runner = yield* w.runners("fix");
      expect((yield* runner.start(request))._tag).toBe("Accepted");
      const real = w.real.get("fix") as Real;
      const told = yield* toDone(real);
      expect(told._tag).toBe("Delivered");
      if (told._tag === "Delivered") expect(told.delivered.ending._tag).toBe("Output");
    }),
  );
});
