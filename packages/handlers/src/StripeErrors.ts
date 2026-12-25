import * as Data from "effect/Data";

/**
 * Stripe could not be asked, or refused: the route's 502 with `message`, as the Rust's
 * `stripe_error` answers whatever Stripe said. `message` is what the Rust would show the user:
 * the path, Stripe's status and its `error.message`, never more of Stripe's answer, never a
 * secret. `down`: Stripe did not say no (it did not answer, failed, or was busy), so the same
 * request may do later what it did not now; else Stripe refused the request itself.
 */
export class StripeFailed extends Data.TaggedError("StripeFailed")<{
  readonly message: string;
  readonly down: boolean;
  /** Stripe's status, when it answered one. */
  readonly status?: number;
  /** Stripe's `error.type`, when it gave one: `idempotency_error`, say. */
  readonly type?: string;
  /**
   * Stripe answered with what it kept under the request's key (`Idempotent-Replayed: true`): every
   * request sent with that key gets the same, so all may act on it alike.
   */
  readonly replayed?: boolean;
  /** The request's budget was spent: this call sent nothing. */
  readonly spent?: boolean;
}> {}
