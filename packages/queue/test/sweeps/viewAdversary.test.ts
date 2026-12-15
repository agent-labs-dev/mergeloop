// Every kind of the model, four seeds each: the adversary's runs (`support/viewAdversary.ts`).
import { KINDS } from "../support/leavingModel.ts";
import { adversaryCases } from "../support/viewAdversary.ts";

adversaryCases(Object.keys(KINDS), [1, 2, 3, 4]);
