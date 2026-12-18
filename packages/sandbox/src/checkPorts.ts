// The runner's `check` and `handed` ports (`JobRunner.ts`): the job program's own done check
// (`Handed.check`, `@mergeloop/job`) over the JobBox's files as the object's rows hold them, so what
// the runner accepts at done is what the program would hand back, read by the same rules.
//
// - `check`: the run's parts read in a transaction of their own (`check` runs between the runner's
//   transactions), each file whole by name as the delivery reads them (`filesOf`), checked against
//   the job's task, and told as the result (`endingOf`): an output, `Invalid` with the check's
//   reason, or `Unfinished` with the program's. A part the done names that is not stored is no
//   answer: the check dies, nothing is decided, and the done asked again checks again.
// - `handed`: the same check, of files already read, for the delivery: what the program handed
//   back, or none when its files do not read as accepted.
// The check alone, which needs nothing of Node: not the job package's index, which runs git.
import * as Handed from "@mergeloop/job/handed";
import * as Effect from "effect/Effect";
import * as D from "./delivered.ts";
import type * as JR from "./JobRunner.ts";
import type * as J from "./job.ts";
import * as Mailbox from "./mailbox.ts";
import type * as R from "./runner.ts";

/** What the ports read: the object's transaction, and its stored parts. */
export interface Deps {
  readonly transaction: JR.Storage["transaction"];
  readonly read: (key: Mailbox.PartKey) => Effect.Effect<Uint8Array | undefined>;
}

/** The task the job program's check holds a request's files to. */
export const taskOf = (request: J.Request): Handed.Task => ({
  type:
    request.task === "fix" ? "fix_checks" : request.task === "answer" ? "question" : request.task,
});

/** The program's check of `files`, as the delivery tells it. */
const checkedOf = (job: R.Job, files: D.Files): D.Checked => {
  const c = Handed.check(taskOf(job.request), files as Handed.Files<true>);
  if (c._tag === "Invalid") return c;
  return {
    _tag: "Accepted",
    result: c.result,
    ...(c.review === undefined ? {} : { review: c.review }),
    ...(c.answer === undefined ? {} : { answer: c.answer }),
  };
};

/** The runner's `check` and `handed` ports over the object's own rows. */
export const make = (deps: Deps): Pick<JR.Ports, "check" | "handed"> => ({
  check: (job, parts) =>
    Effect.gen(function* () {
      if (!("run" in job.phase)) return yield* Effect.die("a done checked with no run");
      const run = job.phase.run;
      const keyOf = (p: Mailbox.Part) => ({ attempt: job.attempt, run, name: p.name, seq: p.seq });
      const read = yield* deps.transaction(D.filesOf(parts, (p) => deps.read(keyOf(p))));
      if (read._tag === "Unreadable")
        return yield* Effect.die(`the part ${Mailbox.partKey(keyOf(read.part))} ${read.why}`);
      return D.endingOf(checkedOf(job, read.files), parts);
    }),
  handed: (job, files) => {
    const c = checkedOf(job, files);
    return c._tag === "Accepted"
      ? {
          result: c.result,
          ...(c.review === undefined ? {} : { review: c.review }),
          ...(c.answer === undefined ? {} : { answer: c.answer }),
        }
      : null;
  },
});
