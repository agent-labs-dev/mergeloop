// The request bodies an isolate holds, counted: in all (`ISOLATE_BODIES`, against the isolate's
// 128 MB) and per job (`JOB_BODIES`). The isolate holds at least twice what one job may, so no one
// job's bodies can fill it. A body waits only for:
// - its own job's bound (its job's bodies held, and its own, past `JOB_BODIES`); or
// - the isolate's, which only two or more other jobs' bodies together can fill: a body of at most
//   `JOB_BODIES` is kept out of an isolate of `2 * JOB_BODIES` only by more than `JOB_BODIES`
//   that is not its own job's.
// A body that does not fit waits its turn; a smaller one may pass it only until it has waited
// `AGED_MS`, so none waits for ever behind others. Ageing protects a waiter only against what
// keeps it out: one held back by its own job's bound holds back only its own job's later calls;
// one held back by the isolate's holds back everyone, as an isolate full of others' bodies does.
// The accounting only adds what a hold took and releases what it holds: never less than nothing.

/** The most body bytes one isolate holds. */
export const ISOLATE_BODIES = 24 * 1024 * 1024;

/** The most body bytes one job holds: half the isolate, so no one job fills it. */
export const JOB_BODIES = 12 * 1024 * 1024;

/** How long a waiting body may be passed by smaller ones before nothing passes it. */
export const AGED_MS = 5_000;

/** Room held for a body: released in parts, never past what it holds. */
export interface Hold {
  readonly release: (bytes?: number) => void;
}

interface Waiting {
  readonly job: string;
  readonly n: number;
  readonly since: number;
  readonly go: () => void;
}

export class Bodies {
  used = 0;
  /** The most held at once: for tests to read. */
  most = 0;
  private readonly byJob = new Map<string, number>();
  private readonly queue: Array<Waiting> = [];
  readonly max: number;
  readonly perJob: number;
  private readonly now: () => number;
  constructor(max = ISOLATE_BODIES, perJob = JOB_BODIES, now: () => number = Date.now) {
    // Below twice a job's bound, one job's bodies could fill the isolate and hold every other back.
    if (max < 2 * perJob) throw new Error("an isolate that one job's bodies could fill");
    this.max = max;
    this.perJob = perJob;
    this.now = now;
  }

  /** Room for `n` bytes of `job`'s, when there is some, or until `signal` aborts. */
  acquire(job: string, n: number, signal?: AbortSignal): Promise<Hold> {
    return new Promise((resolve, reject) => {
      // A size is a whole number of bytes: anything else could take room back, or never fit.
      if (!Number.isSafeInteger(n) || n < 0) return reject(new Error("not a size"));
      if (n > this.perJob || n > this.max) return reject(new Error("a body no bound can hold"));
      if (signal?.aborted === true) return reject(new Error("the body was given up"));
      const entry: Waiting = {
        job,
        n,
        since: this.now(),
        go: () => {
          signal?.removeEventListener("abort", gone);
          resolve(this.hold(job, n));
        },
      };
      const gone = () => {
        const i = this.queue.indexOf(entry);
        if (i !== -1) this.queue.splice(i, 1);
        reject(new Error("the body was given up"));
        this.drain();
      };
      signal?.addEventListener("abort", gone, { once: true });
      this.queue.push(entry);
      this.drain();
    });
  }

  private fits(w: Waiting): boolean {
    return this.used + w.n <= this.max && (this.byJob.get(w.job) ?? 0) + w.n <= this.perJob;
  }

  private hold(job: string, n: number): Hold {
    let left = n;
    return {
      release: (bytes = left) => {
        const k = Math.max(0, Math.min(bytes, left));
        left -= k;
        this.used -= k;
        const mine = (this.byJob.get(job) ?? 0) - k;
        if (mine > 0) this.byJob.set(job, mine);
        else this.byJob.delete(job);
        this.drain();
      },
    };
  }

  private drain() {
    // Jobs waiting behind one of their own that has waited long enough.
    const shut = new Set<string>();
    for (let i = 0; i < this.queue.length; ) {
      const w = this.queue[i] as Waiting;
      if (shut.has(w.job)) {
        i++;
        continue;
      }
      if (!this.fits(w)) {
        if (this.now() - w.since >= AGED_MS) {
          // Ageing protects a waiter against what keeps it out, and only that: its own job's
          // bound holds back its own job; the isolate's holds back everyone.
          const ownJob = (this.byJob.get(w.job) ?? 0) + w.n > this.perJob;
          if (!ownJob) return;
          shut.add(w.job);
        }
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.used += w.n;
      this.byJob.set(w.job, (this.byJob.get(w.job) ?? 0) + w.n);
      this.most = Math.max(this.most, this.used);
      w.go();
    }
  }
}
