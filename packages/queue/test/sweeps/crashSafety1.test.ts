// Share 1 of 4 of the crash-safety sweep (`test/support/crashSafety.ts`): a CI runner runs the
// shares side by side.
import { sweep } from "../support/crashSafety.ts";

await sweep(0, 4);
