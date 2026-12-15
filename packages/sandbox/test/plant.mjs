// Plants each defect the reviews found back into the code, one at a time, and runs the shell's
// model (`test/sweeps/shell-model.test.ts`) on it, its reachability off, so only a property can
// catch it. The model runs in windows: each its own base of `PLANT_SEEDS` seeds (as many as CI
// runs), each stopped at its first failure. A plant's catch rate is the share of windows that
// caught it, over `PLANT_WINDOWS` windows (20 by default). Every file is restored after each plant,
// whatever happens. A plant caught in fewer than 99% of windows fails the script.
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
        "for (const o of yield* storage.owed) if (o.at < first) first = o.at;",
        "if (job !== undefined) for (const o of yield* storage.owed) if (o.at < first) first = o.at;",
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
        "yield* heard(c, yield* asked(ports.containers.destroy(attempt, c.run)), {",
        "yield* heard(c, yield* asked(ports.containers.destroyAttempt(attempt)), {",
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
        'if (Mailbox.storedAnswer(held, caller) !== undefined || answer._tag !== "Done")',
        'if (answer._tag !== "Done")',
      ],
      [
        "src/mailbox.ts",
        "if (stored !== undefined) return stored;",
        'if (stored !== undefined && stored._tag === "Spec") return stored;',
      ],
    ],
  ],
  NF1: [
    "an alarm that fires while a drain runs sets itself for now",
    [
      [
        "src/RunnerObject.ts",
        "const floor = flying ? now + R.STOP_TICK_MS : now;",
        "const floor = now;",
      ],
      [
        "src/RunnerObject.ts",
        "      draining\n        ? commit(() => Effect.void)",
        "      false\n        ? commit(() => Effect.void)",
      ],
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
      [
        "src/runner.ts",
        'until: (job) => notifyEndsAt(job.phase as Extract<Phase, { _tag: "Notifying" }>),',
        "until: NEVER,",
      ],
    ],
  ],
  // The reviewer's five, from the third round, as they gave them.
  P1: [
    "the drain's settling sets no alarm (alarm and outbox)",
    [
      [
        "src/RunnerObject.ts",
        "      return commit(() => Effect.void).pipe(",
        "      return Effect.void.pipe(",
      ],
    ],
  ],
  P2: [
    "a release with no lease held records nothing (leases)",
    [
      [
        "src/JobSlots.ts",
        "          if (held?.attempt !== attempt) {\n            yield* released(key, attempt, until);\n            return false;\n          }",
        "          if (held?.attempt !== attempt) {\n            return false;\n          }",
      ],
    ],
  ],
  P3: [
    "a destroy stays current once its run is destroyed (currency)",
    [
      [
        "src/runner.ts",
        "return sameRun(job, c) && c.check === job.checks && p.destroyedAt === undefined;",
        "return sameRun(job, c) && c.check === job.checks && p !== undefined;",
      ],
    ],
  ],
  P4: [
    "done takes the run's files whatever the deadline (done)",
    [
      [
        "src/JobRunner.ts",
        "const taken = waits(yield* storage.job, now);",
        "const taken = true; void waits;",
      ],
    ],
  ],
  P5: [
    "every request has one digest (parameters)",
    [
      [
        "src/JobRunner.ts",
        "const bytes = new TextEncoder().encode(canonical(r));",
        'const bytes = new TextEncoder().encode("one");',
      ],
    ],
  ],
};

const WINDOWS = Number(process.env.PLANT_WINDOWS ?? 20);
const SEEDS = Number(process.env.PLANT_SEEDS ?? 2_000);
const FIRST = Number(process.env.PLANT_FIRST_WINDOW ?? 0);
const wanted = process.argv.slice(2);
const rows = [];
let missed = 0;
/** The files as they were before the plant in place: put back however the script ends. */
let saved = new Map();
const restore = () => {
  for (const [file, text] of saved) writeFileSync(file, text);
  saved = new Map();
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    restore();
    process.exit(130);
  });
for (const [name, [what, edits]] of Object.entries(PLANTS)) {
  if (wanted.length > 0 && !wanted.includes(name)) continue;
  saved = new Map();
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
        "test/sweeps/shell-model.test.ts",
      ],
      {
        encoding: "utf8",
        // Bounded, so the script puts the files back itself, whatever the model does.
        timeout: Number(process.env.PLANT_TIMEOUT_MS ?? 540_000),
        env: {
          ...process.env,
          SWEEPS: "1",
          SHELL_MODEL_REACH: "skip",
          SHELL_MODEL_SEEDS: String(SEEDS),
          SHELL_MODEL_WINDOWS: String(WINDOWS),
          SHELL_MODEL_FIRST_WINDOW: String(FIRST),
        },
      },
    );
    const out = `${run.stdout}\n${run.stderr}`;
    const windows = out.split("\n").filter((l) => /^window \d+: /.test(l));
    const caught = windows.filter((l) => !l.endsWith("not caught"));
    const seeds = caught.map(
      (l) => Number(/seed (\d+)/.exec(l)?.[1]) - SEEDS * Number(/^window (\d+)/.exec(l)?.[1]),
    );
    const props = [...new Set(caught.map((l) => /\[(\d)\]/.exec(l)?.[1]))].sort().join(",");
    const rate = caught.length / WINDOWS;
    if (rate < 0.99) missed++;
    rows.push([
      name,
      what,
      windows.length > 0
        ? `${windows.length < WINDOWS ? `(${windows.length} of ${WINDOWS} windows run) ` : ""}${caught.length}/${WINDOWS} windows, property ${props}, seeds to catch: median ${seeds.sort((a, b) => a - b)[Math.floor(seeds.length / 2)] ?? "-"}, most ${Math.max(0, ...seeds)}`
        : `the model did not run (exit ${run.status})`,
    ]);
  } finally {
    restore();
  }
  const [n, w, got] = rows.at(-1);
  console.log(`${n} | ${w} | ${got}`);
}
process.exit(missed > 0 ? 1 : 0);
