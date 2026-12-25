// The Sandbox Worker, as a name the other Workers bind its objects by (`.from(Sandbox)`): declared
// apart from its implementation (`Sandbox.ts`), so a Worker that binds it carries none of it.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type { JobSlotsObject } from "@mergeloop/sandbox/object";
import type { JobRunnerObject } from "@mergeloop/sandbox/runner-object";
import type { LoginRenewals } from "./LoginRenewals.ts";

/**
 * The Worker: declared before its implementation, so each object it hosts reaches the other as
 * this Worker's (`.from(Sandbox)`), the same namespace as its own, and neither waits on the other.
 */
export class Sandbox extends Cloudflare.Worker<
  Sandbox,
  Cloudflare.WorkerShape,
  JobRunnerObject | JobSlotsObject | LoginRenewals
>()("Sandbox") {}
