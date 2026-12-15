// Run by `sweeps/handlerGates.test.ts` in a fresh process with --expose-gc, one path per run (its
// one argument, one of `PATHS`): a call with a body of about 7 MiB down that path, paused at each
// of its awaits in turn (every port call, `handlerPathRun.ts`), its heap collected there, and what
// it retains (ArrayBuffers and the V8 heap) compared with what `Bodies` counts for it. Prints
// `{ path, gates: [{ at, name, counted, retained }], held: [the Held methods reached] }`.
import { Held } from "../../src/handler.ts";
import { MODEL, TRIGGERS } from "../handlerHarness.ts";
import { PATHS, type Path, run } from "../handlerPathRun.ts";
import { capture } from "../upstream.ts";

const path = process.argv[2] as Path;
if (!PATHS.includes(path)) throw new Error(`no path ${path}`);

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const collect = async () => {
  for (let i = 0; i < 4; i++) {
    gc();
    await turn();
  }
};
const used = () => {
  const m = process.memoryUsage();
  return m.arrayBuffers + m.heapUsed;
};

// The `Held` methods this path reaches, for the sweep to check none is reached by no path.
const held = new Set<string>();
const proto = Held.prototype as unknown as Record<string, (...a: Array<unknown>) => unknown>;
for (const name of Object.getOwnPropertyNames(Held.prototype).filter((n) => n !== "constructor")) {
  const f = proto[name] as (...a: Array<unknown>) => unknown;
  proto[name] = function (this: unknown, ...a: Array<unknown>) {
    held.add(name);
    return f.apply(this, a);
  };
}

const streamed = await capture("messages", { text: "Done." }, MODEL);
// The path's awaits, in order: a run untouched.
const names: Array<string> = [];
await run(streamed, path, "hang-up", "at once", undefined, {
  big: true,
  ticking: false,
  gate: (name) => {
    names.push(name);
    return undefined;
  },
});

// Untriggered, paused at every await in turn; then each trigger come at each await of the path,
// paused there and at every await after it (the cut, the job's end, the CLI gone), each run alone.
const gates: Array<{
  trigger: string;
  from: number;
  at: number;
  name: string;
  counted: number;
  retained: number;
}> = [];
for (const trigger of [undefined, ...TRIGGERS])
  for (let from = 0; from < (trigger === undefined ? 1 : names.length); from++) {
    await collect();
    const start = used();
    let seen = 0;
    // The measurements, which a run whose CLI goes meanwhile may end before: waited for after it.
    const measuring: Array<Promise<void>> = [];
    await run(streamed, path, trigger ?? "hang-up", "at once", undefined, {
      big: true,
      ticking: false,
      // A gate before `from` passes at once, as in the run untouched, so the path goes the same way.
      gate: (name, counted, now) => {
        const at = seen++;
        if (at < from) return undefined;
        if (at === from && trigger !== undefined) now();
        const m = collect().then(() => {
          gates.push({
            trigger: trigger ?? "none",
            from,
            at,
            name,
            counted: counted(),
            retained: used() - start,
          });
        });
        measuring.push(m);
        return m;
      },
    });
    await Promise.all(measuring);
    if (trigger === undefined && gates.length < names.length)
      throw new Error(`${path}: ${gates.length} of ${names.length} awaits reached`);
  }
console.log(JSON.stringify({ path, names, gates, held: [...held].sort() }));
