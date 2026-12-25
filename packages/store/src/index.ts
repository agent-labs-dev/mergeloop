import * as Layer from "effect/Layer";
import { Heard } from "./Heard.ts";
import { migrate } from "./Migrations.ts";
import { ReadCache } from "./ReadCache.ts";
import { RepoStore } from "./RepoStore.ts";
import { ReviewStore } from "./ReviewStore.ts";

export * from "./Heard.ts";
export { clipUtf8 } from "./internal.ts";
export * as Migrations from "./Migrations.ts";
export * from "./QueueStore.ts";
export * from "./ReadCache.ts";
export * from "./RepoStore.ts";
export * from "./ReviewStore.ts";
export * from "./reviewEnd.ts";
export { StoreError } from "./StoreError.ts";

/** The repo's stores over the `SqlClient` given, built once the database is migrated. */
export const layer = Layer.mergeAll(
  RepoStore.layer,
  ReadCache.layer,
  ReviewStore.layer,
  Heard.layer,
).pipe(Layer.provideMerge(Layer.effectDiscard(migrate)));
