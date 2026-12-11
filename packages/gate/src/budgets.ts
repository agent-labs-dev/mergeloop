// A job's budgets on what the gate lets through. The decision needs nothing from them: it never
// depends on a count, so it stays pure. The gate that sends a request asks the runner before it sends an
// allowed request and for leases of response bytes as they stream, and records each denial with
// `recordDenial`, answering 429 without a runner call once the denials are spent.
import type { Denial } from "./decide.ts";

export const EXTERNAL_REQUESTS = 50_000;
export const DENIED_REQUESTS = 1_000;
export const RESPONSE_BYTES = 6 * 1024 ** 3;
/** Response bytes are taken from the runner in leases of this size. */
export const RESPONSE_LEASE = 64 * 1024 ** 2;

/** What the gate asks of the runner for one job. Each answers false once its budget is spent. */
export interface Budgets {
  readonly request: () => Promise<boolean>;
  readonly responseBytes: (bytes: number) => Promise<boolean>;
  readonly denied: (denial: Denial) => Promise<boolean>;
}
