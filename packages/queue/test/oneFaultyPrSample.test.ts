// The normal run's sample of the generated model of one faulty PR among healthy ones
// (`support/oneFaultyPr.ts`): the cases no other test here catches a defect of. The whole model,
// the reviewer's cases among its points, runs with the sweeps (`sweeps/oneFaultyPr*`).
import { it } from "@effect/vitest";
import { check, name, sample } from "./support/oneFaultyPr.ts";

it.effect.each(sample().map((c) => [name(c), c] as const))("%s", ([, c]) => check(c));
