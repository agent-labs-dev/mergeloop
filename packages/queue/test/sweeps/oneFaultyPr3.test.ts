// The generated model of one faulty PR among healthy ones (`support/oneFaultyPr.ts`), shard
// 3 of 4: every case.
import { it } from "@effect/vitest";
import { check, name, shard } from "../support/oneFaultyPr.ts";

it.effect.each(shard(2, 4).map((c) => [name(c), c] as const))("%s", ([, c]) => check(c));
