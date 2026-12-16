// Share 3 of the endings' cut sweep (`syncEndings.ts`): each ending a sync makes, and a job's
// as the control, cut about its label writes, with each person's act and each lag of a read.
import { describe, it } from "@effect/vitest";
import { sweepEndings } from "../support/syncEndings.ts";

await sweepEndings(2, 3, describe, { effect: it.effect, fails: it.effect.fails });
