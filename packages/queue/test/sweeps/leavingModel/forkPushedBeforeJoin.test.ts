// The generated model of how an enqueue ends (`support/leavingModel.ts`): every case of `forkPushedBeforeJoin`, a
// file of its own so the sweeps' parts (`--shard`) share the kinds evenly.
import { cases } from "../../support/leavingModel.ts";
import { runCases } from "../../support/leavingModelCases.ts";

runCases(cases(["forkPushedBeforeJoin"]));
