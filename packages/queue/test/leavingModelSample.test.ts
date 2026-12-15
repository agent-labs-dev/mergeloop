// A fixed sample of the generated model of how an enqueue ends (`support/leavingModel.ts`): one
// cut of each kind, and the case that caught each defect planted back. The whole model runs with
// the sweeps.
import { KINDS, PLANTED, sample } from "./support/leavingModel.ts";
import { runCases } from "./support/leavingModelCases.ts";

runCases([...sample(Object.keys(KINDS)), ...PLANTED]);
