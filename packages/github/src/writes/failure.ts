// The failure of a write that went out once: GitHub may have done it, which only the caller,
// with its own guards, can tell.
import { GitHubFailed } from "../errors.ts";
import { type Response, statusError } from "../http/Api.ts";
import { isSuccess } from "../http/transport.ts";

/** A non-2xx answer to a write sent once: a 5xx says it may have gone through. */
export const writeError = (what: string, res: Response) =>
  res.status >= 500
    ? new GitHubFailed({
        reason: `${what}: ${res.status}, sent once: GitHub may have done it`,
      })
    : statusError(what, res);

export const ok = (res: Response): boolean => isSuccess(res.status);
