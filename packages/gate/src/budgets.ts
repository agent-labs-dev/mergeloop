// A job's budgets on what the gate lets through. The decision needs nothing from them: it never
// depends on a count, so it stays pure. The job's budget of requests is checked and spent by the
// runner in the grant it gives each request (`send.ts`); the gate asks it for leases of response
// bytes as they stream, and records each denial, answering 429 without a runner call once the
// denials are spent.
import type { Denial } from "./decide.ts";

export const EXTERNAL_REQUESTS = 50_000;
export const DENIED_REQUESTS = 1_000;
export const RESPONSE_BYTES = 6 * 1024 ** 3;
/** Response bytes are taken from the runner in leases of this size. */
export const RESPONSE_LEASE = 64 * 1024 ** 2;

/**
 * What the gate asks of the runner for one job, with the call of the request it asks for (`send.ts`).
 * Each answers false once its budget is spent.
 */
export interface Budgets<C = void> {
  readonly responseBytes: (bytes: number, call: C) => Promise<boolean>;
  readonly denied: (denial: Denial, call: C) => Promise<boolean>;
}
