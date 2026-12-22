// The job runners as the Api's objects reach them, and the switches that let them: the Sandbox's
// runners' object, bound to the Api's Worker outside dev only, as the Sandbox itself is deployed
// (`sandboxUnlessDev`); `MERGELOOP_SANDBOX`, which says whether the queues ask them for jobs; and
// `MERGELOOP_REVIEW`, which says whether the queues' agent reviews run on them too.
//
// The switches are bound by the plan as the queues' own is (`MERGELOOP_QUEUE`): on for exactly
// `true`, off for anything else, unset too, and off in a dev stack, which has no Sandbox. Each is
// off unless the deployer sets it: with the sandbox's off, the queues answer every job as not
// ported, as before; with the review's off, or the sandbox's, the review gate refuses as not ported
// and no repo's alarm wakes a review, as before.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { JobRunnerObject } from "@mergeloop/sandbox/runner-object";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { devRoutesAtRuntime, exactlyTrue } from "./DevRoutes.ts";
import { Sandbox } from "./SandboxTag.ts";

/** The Worker variable that lets the queues ask the Sandbox's runners for jobs. */
export const SANDBOX_SWITCH = "MERGELOOP_SANDBOX";

/** At plan, what the plan binds: what the deployer set, exactly `true` on; a dev stack's, off. */
export const sandboxSwitchForStack = (dev: boolean) =>
  Effect.map(Config.option(Config.String(SANDBOX_SWITCH)), (set) =>
    !dev && Option.contains(set, "true") ? "true" : "false",
  );

/** Whether the queues ask the runners for jobs, read as the plan bound it: off but for `true`. */
export const sandboxSwitchAtRuntime = exactlyTrue(SANDBOX_SWITCH);

/** The Worker variable that lets the queues' agent reviews run on the runners. */
export const REVIEW_SWITCH = "MERGELOOP_REVIEW";

/** At plan, what the plan binds: what the deployer set, exactly `true` on; a dev stack's, off. */
export const reviewSwitchForStack = (dev: boolean) =>
  Effect.map(Config.option(Config.String(REVIEW_SWITCH)), (set) =>
    !dev && Option.contains(set, "true") ? "true" : "false",
  );

/** Whether the queues' reviews run, read as the plan bound it: off but for `true`. */
export const reviewSwitchAtRuntime = exactlyTrue(REVIEW_SWITCH);

const stackIsDev = Effect.serviceOption(Alchemy.AlchemyContext).pipe(
  Effect.map((context) => Option.isSome(context) && context.value.dev),
);

/**
 * The runners' namespace, bound to the Worker that yields this, but in a dev stack, which deploys
 * no Sandbox: none. Read at plan from the stack, running from the dev routes the plan bound.
 */
export const runnersUnlessDev = Effect.gen(function* () {
  const plan = (yield* Alchemy.ALCHEMY_PHASE) === "plan";
  const dev = plan ? yield* stackIsDev : yield* devRoutesAtRuntime;
  if (dev) return Option.none();
  // By the Sandbox's script name, the stack's own: the Api does not host the Sandbox, so it names
  // it by reference, and plans after it.
  return Option.some(yield* JobRunnerObject.from(Cloudflare.Worker.ref(Sandbox)));
}).pipe(Effect.orDie);

/**
 * The runners a repo's alarm asks for jobs: where the switch is on, the stack binds them, and no
 * dev stack's test answers the sandbox's calls from its fakes; else none, and the queue's sandbox
 * is none, as before.
 */
export const runnersFor = <N>(
  on: boolean,
  runners: Option.Option<N>,
  faked: boolean,
): Option.Option<N> => (on && !faked ? runners : Option.none());
