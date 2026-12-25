// The queue each job runner tells its results on: the Sandbox's runners send on it, the Api's
// consumer reads it (`Notices.ts`). Declared apart, so each Worker names it without the other.
import * as Cloudflare from "@alchemy.run/cloudflare";

export const JobResults = Cloudflare.Queues.Queue("JobResults");
