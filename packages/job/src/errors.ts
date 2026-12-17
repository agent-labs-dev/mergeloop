// How an agent's run ended, when that is not the PR's failure: each becomes the job's outcome of
// its name, as the Rust's `AgentTimedOut`, `AgentOverTurns` and `AgentUnavailable` do.

/** The agent outlasted its time: not the PR's failure, and the job says so. */
export class AgentTimedOut extends Error {}
/** The agent went over its turns: a run with the same turns on the same work goes over again. */
export class AgentOverTurns extends Error {}
/** The model's provider would not run the agent, before it did any work. */
export class AgentUnavailable extends Error {}
