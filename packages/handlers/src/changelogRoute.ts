// `/api/changelog`: `latest` of `crates/web/src/changelog.rs`, from the entries the Worker carries.
import { ChangelogHandlers } from "@mergeloop/api/handlers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import entries from "./changelog.json" with { type: "json" };
import { type Bundled, LATEST } from "./changelog.ts";

/** The newest entries, for the dashboard to tell what a reload brings: those it didn't have. */
export const latest = (all: ReadonlyArray<Bundled>) =>
  all.slice(0, LATEST).map(({ slug, title, kind }) => ({ slug, title, kind }));

export const ChangelogLive = Layer.succeed(
  ChangelogHandlers,
  ChangelogHandlers.of({ latest: () => Effect.succeed(latest(entries as ReadonlyArray<Bundled>)) }),
);
