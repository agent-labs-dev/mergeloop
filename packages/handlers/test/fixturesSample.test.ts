// A sample of the sweeps' `fixtures*.test.ts` files: a few wrong ports, each walked over its own group's
// routes only, so the normal run still shows the walk rejecting them. The sweeps walk each wrong
// port over every route, which also shows no other group breaks: some 27 000 fresh worlds.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import type { GROUPS } from "../src/index.ts";
import {
  doEverything,
  doNothing,
  readsAllTenants,
  storesBeforeTheAdminCheck,
} from "./fixtures/ports.ts";
import { parsesBeforeVerifying } from "./fixtures/stripePorts.ts";
import { ROUTES } from "./routes.ts";
import { breaches, walk } from "./walk.ts";

type Group = (typeof GROUPS)[number];
const routesOf = (g: Group) => ROUTES.filter((r) => r.group === g);
const endpointsOf = (g: Group) => routesOf(g).map((r) => r.endpoint);

describe("the walk over a group's routes, its port swapped", () => {
  it.effect("rejects a queue port that does nothing", () =>
    Effect.gen(function* () {
      const found = breaches(
        yield* walk({ queue: doNothing("queue", endpointsOf("queue")) }, routesOf("queue")),
      );
      expect(found.length).toBeGreaterThan(0);
    }),
  );

  it.effect("rejects an auth port that ignores the caller", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ auth: doEverything("auth") }, routesOf("auth")));
      expect(found.length).toBeGreaterThan(0);
    }),
  );

  it.effect("rejects a port that reads every tenant's rows", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ queue: readsAllTenants }, routesOf("queue")));
      expect(found.some((b) => b.startsWith("queue.history as user: holds planted0ws2"))).toBe(
        true,
      );
    }),
  );

  it.effect("rejects a port that stores `enabled` before GitHub said the caller may", () =>
    Effect.gen(function* () {
      const found = breaches(yield* walk({ repos: storesBeforeTheAdminCheck }, routesOf("repos")));
      expect(found).toContain("repos.setRepo as token: refused 403, yet changed repos");
      expect(found.filter((b) => !b.startsWith("repos.setRepo"))).toEqual([]);
    }),
  );

  it.effect("rejects a webhook that reads its body before its signature", () =>
    Effect.gen(function* () {
      const found = breaches(
        yield* walk({ webhooks: parsesBeforeVerifying }, routesOf("webhooks")),
      );
      expect(found).toContain("webhooks.stripe/unsigned as user: 400, the Rust's rule says 401");
    }),
  );
});
