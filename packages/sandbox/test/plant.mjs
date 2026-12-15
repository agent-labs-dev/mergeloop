// Plants each defect the reviews found back into the code, one at a time, and runs the shell's
// model alone, its reachability off, so only a property can catch it: which one did, at which
// seed. Every file is restored after each, whatever happens. A defect the model does not catch
// fails the script.
//
//   node test/plant.mjs            every defect
//   node test/plant.mjs F7 NF2     those named
//
// Run from `packages/sandbox`. It runs vitest under `nice -n 15` with two workers.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

/** Each defect: what it was, and the edits that put it back. */
const PLANTS = {
  F1: [
    "the alarm ignores what is owed once the record is gone",
    [
      [
        "src/RunnerObject.ts",
        "...owed.map((o) => o.at)]",
        "...(job === undefined ? [] : owed.map((o) => o.at))]",
      ],
    ],
  ],
  F2: [
    "a purge deletes whatever record there is",
    [
      [
        "src/RunnerObject.ts",
        "yield* storage.purge(c.attempt);",
        "yield* storage.purge(Number.MAX_SAFE_INTEGER);",
      ],
    ],
  ],
  F3: [
    "the outbox runs only its head",
    [
      [
        "src/RunnerObject.ts",
        "const first = (yield* storage.owed).find(",
        "const first = (yield* storage.owed).slice(0, 1).find(",
      ],
    ],
  ],
  F4: [
    "the spec is served in one transaction and its event taken in another",
    [
      [
        "src/JobRunner.ts",
        `        object.within((step, now) =>
          Effect.tap(mailbox.specIn(caller, now), (a) =>
            a._tag === "Spec" ? step(a.event) : Effect.void,
          ),
        ),`,
        `        Effect.tap(mailbox.spec(caller), (a) =>
          a._tag === "Spec" ? object.event(a.event) : Effect.void,
        ),`,
      ],
    ],
  ],
  F5: [
    "a start sent again after the spec was served writes it back, and it is served again",
    [
      ["src/mailbox.ts", "if (box.specServed || body === undefined)", "if (body === undefined)"],
      [
        "src/JobRunner.ts",
        "if (!served) yield* storage.putSpec(ports.specOf(job));",
        "yield* storage.putSpec(ports.specOf(job));",
      ],
      [
        "src/runner.ts",
        'in: (s) => s.endsWith(":booting"),',
        'in: (s) => s.endsWith(":booting") || s.endsWith(":working"),',
      ],
    ],
  ],
  F6: [
    "the runner says stopped while it is stopping",
    [
      [
        "src/JobRunner.ts",
        "job.attempt !== lease.attempt || !R.containersMay(job)",
        'job.attempt !== lease.attempt || job.phase._tag === "Stopping" || !R.containersMay(job)',
      ],
    ],
  ],
  F7: [
    "the machine's destroy of a run destroys every run of the attempt",
    [
      [
        "src/JobRunner.ts",
        "yield* heard(c, yield* ports.containers.destroy(attempt, c.run), {",
        "yield* heard(c, yield* ports.containers.destroyAttempt(attempt), {",
      ],
    ],
  ],
  F8: [
    "a destroy whose answer is unknown is taken as done",
    [
      [
        "src/JobRunner.ts",
        '            did: () => ({ _tag: "RunsDestroyed", attempt, run: c.run }),\n          });',
        '            did: () => ({ _tag: "RunsDestroyed", attempt, run: c.run }),\n            unknown: () => ({ _tag: "RunsDestroyed", attempt, run: c.run }),\n          });',
      ],
    ],
  ],
  F9: [
    "an update is sent past the move's deadline",
    [["src/runner.ts", "    until: (job) => moving_(job).deadline,", "    until: NEVER,"]],
  ],
  F10: [
    "a Publisher's word it has its spec is taken as the JobBox's",
    [
      [
        "src/JobRunner.ts",
        'object.event({ _tag: "PublisherFetched", attempt, run }),',
        'object.event({ _tag: "SpecFetched", attempt, run }),',
      ],
    ],
  ],
  F11: [
    "done checks a run's files whatever the machine waits on",
    [
      [
        "src/JobRunner.ts",
        "if (waits(job, now)) return { answer, job };",
        "if (job !== undefined) return { answer, job };",
      ],
      [
        "src/JobRunner.ts",
        'if (answered || answer._tag !== "Done")',
        'if (answer._tag !== "Done")',
      ],
      [
        "src/mailbox.ts",
        "held.answered !== undefined)\n          return held.answered;",
        "false)\n          return held.answered;",
      ],
    ],
  ],
  NF1: [
    "an alarm that fires while a drain runs sets itself for now",
    [
      [
        "src/RunnerObject.ts",
        "const floor = draining ? now + R.STOP_TICK_MS : now;",
        "const floor = now;",
      ],
      [
        "src/RunnerObject.ts",
        "if (set !== null && set <= now && !draining) return;",
        "if (set !== null && set <= now) return;",
      ],
      ["src/RunnerObject.ts", "        if (draining) {", "        if (false) {"],
    ],
  ],
  NF2: [
    "a lease is freed though its destroy is not known done",
    [["src/JobSlots.ts", "const write = destroyed", "const write = true"]],
  ],
  NF3: [
    "a read, an update or a delivery is sent stale or past its deadline",
    [
      [
        "src/runner.ts",
        "latest: (job, c) => c.update === moving_(job).updates,",
        "latest: ALWAYS,",
      ],
      ["src/runner.ts", "latest: (job, c) => c.read === moving_(job).reads,", "latest: ALWAYS,"],
      [
        "src/runner.ts",
        '    until: (job) => (moving_(job).awaiting === "confirming" ? moving_(job).deadline : Infinity),',
        "    until: NEVER,",
      ],
      ["src/runner.ts", "      return p.firstNotifyAt + NOTIFY_FOR_MS;", "      return Infinity;"],
    ],
  ],
};

const wanted = process.argv.slice(2);
const rows = [];
let missed = 0;
for (const [name, [what, edits]] of Object.entries(PLANTS)) {
  if (wanted.length > 0 && !wanted.includes(name)) continue;
  const saved = new Map();
  try {
    for (const [file, from, to] of edits) {
      const text = saved.get(file) ?? readFileSync(file, "utf8");
      if (!saved.has(file)) saved.set(file, text);
      const now = readFileSync(file, "utf8");
      const n = now.split(from).length - 1;
      if (n !== 1) throw new Error(`${name}: ${file} has the text to plant ${n} times`);
      writeFileSync(file, now.replace(from, to));
    }
    const run = spawnSync(
      "nice",
      [
        "-n",
        "15",
        "pnpm",
        "exec",
        "vitest",
        "run",
        "--project",
        "unit",
        "--maxWorkers=2",
        "--silent=false",
        "test/shell-model.test.ts",
      ],
      { encoding: "utf8", env: { ...process.env, SHELL_MODEL_REACH: "skip" } },
    );
    const out = `${run.stdout}\n${run.stderr}`;
    const first = out.split("\n").find((l) => /^seed \d+, .*: \[\d\]/.test(l));
    if (first === undefined) missed++;
    rows.push([name, what, first ?? `NOT CAUGHT (exit ${run.status})`]);
  } finally {
    for (const [file, text] of saved) writeFileSync(file, text);
  }
  const [n, w, got] = rows.at(-1);
  console.log(`${n} | ${w} | ${got}`);
}
process.exit(missed > 0 ? 1 : 0);
