// Every commit of the rate-limited scenario cut, one at a time (`support/rateLimitCuts.ts`).
import { rateLimitCuts } from "../support/rateLimitCuts.ts";

rateLimitCuts(() => true);
