// The generated model of one faulty PR among healthy ones (`support/oneFaultyPr.ts`), shard
// 1 of 4: every case; and the reviewer's cases, as the model's points.
import { it } from "@effect/vitest";
import { check, name, POINTS, shard } from "../support/oneFaultyPr.ts";

it.effect.each(POINTS.map((c) => [name(c), c] as const))("point: %s", ([, c]) => check(c));
it.effect.each(shard(0, 4).map((c) => [name(c), c] as const))("%s", ([, c]) => check(c));
