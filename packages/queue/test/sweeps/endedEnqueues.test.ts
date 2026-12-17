// A run whose enqueue another step ends, every way, point and re-queue, whole and cut at each
// commit from the ending on (`endedEnqueue.ts`).
import { describe, it } from "@effect/vitest";
import { sweepEndedEnqueues } from "../support/endedEnqueue.ts";

await sweepEndedEnqueues(describe, it.effect);
