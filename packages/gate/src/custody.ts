// A run's credentials, kept with its windows in one record: when a token may go onto a request, and
// the tokens themselves, minted when a window first needs one and revoked when it closes. The
// container never holds one: the gate adds it to the request it sends upstream.
//
// `step` is pure: it takes the record and one event and gives the next record and the event's
// answer. The runner applies each event in one transaction, so nothing happens between a window's
// check and its token being handed over, and a window's close and its token being owed a revoke
// are one write. What the record owes (a mint, a revoke) is read from it by `owed`, run after the
// transaction commits, and its answer comes back as an event. After an eviction, what is owed is
// read from the record again and run.
//
// A credential is `None` until a request needs it, then `Minting`, then `Held`; once its window
// closes it is `Closed`, for good: no token is minted or handed over for it again. A token whose
// credential closed, or that lands for a mint no longer wanted, goes onto `owed`, the tokens to
// revoke, until GitHub has revoked it or it has expired. A second request while a token is being
// minted waits for that mint's answer.
//
// The one gap is a token minted and not yet stored: it is in trusted memory only, and a store that
// fails revokes it. An eviction at that instant leaves it to expire, within the hour.
//
// The Rust's job held its read token itself and revoked it once it had fetched, failing the job if
// the revoke failed. Here the token stays in the runner; a failed revoke fails nothing, it is owed.
import type { Decision } from "./decide.ts";
import type { Credential, Props } from "./rows.ts";
import * as Windows from "./windows.ts";

/** The longest a revoke is waited for, before it is left owed. */
export const REVOKE_MS = 10_000;

export type Cred =
  | { readonly _tag: "None" }
  | { readonly _tag: "Minting"; readonly id: number }
  | { readonly _tag: "Held"; readonly token: string; readonly expiresAt: number }
  | { readonly _tag: "Closed" };

/** A token to revoke, and when GitHub stops taking it. */
export interface Owed {
  readonly token: string;
  readonly expiresAt: number;
}

export interface State {
  readonly run: Windows.Run;
  readonly creds: { readonly read: Cred; readonly write: Cred };
  readonly owed: ReadonlyArray<Owed>;
  /** The next mint's id. */
  readonly next: number;
}

export const start = (props: Props, now: number, deadline: number): State => ({
  run: Windows.open(props, now, deadline),
  creds: { read: { _tag: "None" }, write: { _tag: "None" } },
  owed: [],
  next: 1,
});

export type Event =
  | { readonly _tag: "Request"; readonly decision: Decision; readonly now: number }
  | {
      readonly _tag: "Minted";
      readonly credential: Credential;
      readonly id: number;
      readonly token: string;
      readonly expiresAt: number;
    }
  | { readonly _tag: "MintFailed"; readonly credential: Credential; readonly id: number }
  | { readonly _tag: "Revoked"; readonly token: string }
  | { readonly _tag: "Tick"; readonly now: number }
  | { readonly _tag: "End" };

export type Answer =
  /** No credential: the request goes on as it is. */
  | { readonly _tag: "Pass" }
  | { readonly _tag: "Refused" }
  | { readonly _tag: "Inject"; readonly credential: Credential; readonly token: string }
  /** Its token is being minted: the answer comes with the mint's. */
  | { readonly _tag: "Wait"; readonly credential: Credential; readonly id: number };

export type Command =
  | { readonly _tag: "Mint"; readonly credential: Credential; readonly id: number }
  | { readonly _tag: "Revoke"; readonly token: string };

const PASS = { _tag: "Pass" } as const;
const REFUSED = { _tag: "Refused" } as const;

const withCred = (s: State, c: Credential, cred: Cred): State => ({
  ...s,
  creds: { ...s.creds, [c]: cred },
});

/** `c` closed for good: its token, if it has one, owed a revoke. */
const close = (s: State, c: Credential): State => {
  const cred = s.creds[c];
  const owed =
    cred._tag === "Held" ? [...s.owed, { token: cred.token, expiresAt: cred.expiresAt }] : s.owed;
  return withCred({ ...s, owed }, c, { _tag: "Closed" });
};

const closeAll = (s: State, closed: ReadonlyArray<Windows.Window>) =>
  closed.reduce((acc, w) => close(acc, w.credential), s);

export const step = (s: State, e: Event): { readonly state: State; readonly answer: Answer } => {
  switch (e._tag) {
    case "Request": {
      const seen = Windows.see(s.run, e.decision, e.now);
      let next: State = { ...s, run: seen.run };
      let answer: Answer = PASS;
      if (seen.refused) answer = REFUSED;
      else if (seen.inject !== null) {
        const c = seen.inject;
        const cred = next.creds[c];
        if (cred._tag === "Held" && cred.expiresAt > e.now)
          answer = { _tag: "Inject", credential: c, token: cred.token };
        else if (cred._tag === "Minting") answer = { _tag: "Wait", credential: c, id: cred.id };
        else if (cred._tag === "Closed") answer = REFUSED;
        else {
          // None, or a token that has expired: GitHub takes it no more, so nothing is owed for it.
          const id = next.next;
          next = withCred({ ...next, next: id + 1 }, c, { _tag: "Minting", id });
          answer = { _tag: "Wait", credential: c, id };
        }
      }
      // The windows this request closed, its own last use among them, close their credentials.
      return { state: closeAll(next, seen.closed), answer };
    }
    case "Minted": {
      const cred = s.creds[e.credential];
      if (cred._tag === "Minting" && cred.id === e.id)
        return {
          state: withCred(s, e.credential, {
            _tag: "Held",
            token: e.token,
            expiresAt: e.expiresAt,
          }),
          answer: { _tag: "Inject", credential: e.credential, token: e.token },
        };
      // Closed while it was minted, or a mint no longer wanted: revoked, never handed over.
      return {
        state: { ...s, owed: [...s.owed, { token: e.token, expiresAt: e.expiresAt }] },
        answer: REFUSED,
      };
    }
    case "MintFailed": {
      const cred = s.creds[e.credential];
      const state =
        cred._tag === "Minting" && cred.id === e.id
          ? withCred(s, e.credential, { _tag: "None" })
          : s;
      return { state, answer: REFUSED };
    }
    case "Revoked":
      return { state: { ...s, owed: s.owed.filter((o) => o.token !== e.token) }, answer: PASS };
    case "Tick": {
      const expired = Windows.expire(s.run, e.now);
      const next = closeAll({ ...s, run: expired.run }, expired.closed);
      return {
        state: { ...next, owed: next.owed.filter((o) => o.expiresAt > e.now) },
        answer: PASS,
      };
    }
    case "End": {
      const ended = Windows.end(s.run);
      const next = (["read", "write"] as const).reduce(close, { ...s, run: ended.run });
      return { state: next, answer: PASS };
    }
  }
};

/** What the record owes at `now`: each mint asked for, each token to revoke that GitHub still takes. */
export const owed = (s: State, now: number): ReadonlyArray<Command> => [
  ...(["read", "write"] as const).flatMap((c): Array<Command> => {
    const cred = s.creds[c];
    return cred._tag === "Minting" ? [{ _tag: "Mint", credential: c, id: cred.id }] : [];
  }),
  ...s.owed
    .filter((o) => o.expiresAt > now)
    .map((o): Command => ({ _tag: "Revoke", token: o.token })),
];

/** The runner's storage of the record: each call one transaction, committed before it returns. */
export interface Store {
  readonly transaction: <A>(
    f: (s: State) => { readonly state: State; readonly out: A },
  ) => Promise<A>;
  readonly read: () => Promise<State>;
}

/** GitHub, as the runner reaches it. */
export interface GitHub {
  /** A token for the job's repository alone, with `permissions` alone. */
  readonly mint: (permissions: {
    readonly contents: Credential;
  }) => Promise<{ readonly token: string; readonly expiresAt: number }>;
  /** Revokes `token`; resolves when GitHub no longer takes it (a 401 included), rejects if not. */
  readonly revoke: (token: string) => Promise<void>;
}

export interface Clock {
  readonly now: () => number;
  /** Resolves after `ms`. */
  readonly after: (ms: number) => Promise<void>;
}

/** What the sender is told of one request. */
export type Grant =
  | { readonly _tag: "Pass" }
  | { readonly _tag: "Refused" }
  | { readonly _tag: "Inject"; readonly credential: Credential; readonly token: string };

/**
 * A run's custody, as the runner holds it: each event applied in one transaction, then what the
 * record owes run, each answer applied in turn. `activate` runs what is owed after an eviction.
 */
export class Custody {
  readonly #store: Store;
  readonly #github: GitHub;
  readonly #clock: Clock;
  /** Requests waiting on a mint, by its id. */
  readonly #waiting = new Map<number, Array<(g: Grant) => void>>();
  /** Commands running in this instance, so none runs twice at once. */
  readonly #running = new Set<string>();
  readonly #work = new Set<Promise<void>>();

  constructor(store: Store, github: GitHub, clock: Clock) {
    this.#store = store;
    this.#github = github;
    this.#clock = clock;
  }

  /** The grant for one request the gate decided. */
  async request(decision: Decision): Promise<Grant> {
    const now = this.#clock.now();
    const answer = await this.#apply({ _tag: "Request", decision, now });
    if (answer._tag !== "Wait") {
      this.#run();
      return answer;
    }
    const granted = new Promise<Grant>((done) => {
      const all = this.#waiting.get(answer.id) ?? [];
      all.push(done);
      this.#waiting.set(answer.id, all);
    });
    this.#run();
    return granted;
  }

  /** The job ended: every credential closes, its token owed a revoke. */
  async end(): Promise<void> {
    await this.#apply({ _tag: "End" });
    this.#run();
  }

  /** What the runner's alarm does: windows past their time close, and what is owed runs again. */
  async tick(): Promise<void> {
    await this.#apply({ _tag: "Tick", now: this.#clock.now() });
    this.#run();
  }

  /** Runs what the record owes, as an instance does once it starts after an eviction. */
  activate(): void {
    this.#run();
  }

  /** Resolves once nothing this instance started is running. For tests. */
  async settled(): Promise<void> {
    while (this.#work.size > 0) await Promise.allSettled([...this.#work]);
  }

  #apply(e: Event): Promise<Answer> {
    return this.#store.transaction((s) => {
      const { state, answer } = step(s, e);
      return { state, out: answer };
    });
  }

  #answer(id: number, g: Grant) {
    const all = this.#waiting.get(id) ?? [];
    this.#waiting.delete(id);
    for (const done of all) done(g);
  }

  #run(): void {
    const work = (async () => {
      const commands = owed(await this.#store.read(), this.#clock.now());
      // A request waiting on a mint that is no longer wanted (its credential closed before the
      // mint began) and not running here is refused: no answer is coming for it.
      const wanted = new Set(commands.flatMap((c) => (c._tag === "Mint" ? [c.id] : [])));
      for (const id of [...this.#waiting.keys()])
        if (!wanted.has(id) && !this.#running.has(`mint ${id}`)) this.#answer(id, REFUSED);
      await Promise.allSettled(commands.map((c) => this.#command(c)));
    })();
    this.#work.add(work);
    void work.catch(() => {}).finally(() => this.#work.delete(work));
  }

  async #command(c: Command): Promise<void> {
    const key = c._tag === "Mint" ? `mint ${c.id}` : `revoke ${c.token}`;
    if (this.#running.has(key)) return;
    this.#running.add(key);
    try {
      if (c._tag === "Mint") await this.#mint(c.credential, c.id);
      else await this.#revoke(c.token);
    } finally {
      this.#running.delete(key);
    }
  }

  async #mint(credential: Credential, id: number): Promise<void> {
    let minted: { readonly token: string; readonly expiresAt: number };
    try {
      minted = await this.#github.mint({ contents: credential });
    } catch {
      await this.#apply({ _tag: "MintFailed", credential, id }).catch(() => {});
      this.#answer(id, REFUSED);
      return;
    }
    let answer: Answer;
    try {
      answer = await this.#apply({ _tag: "Minted", credential, id, ...minted });
    } catch {
      // Not stored: revoked from trusted memory, as nothing else knows of it.
      await this.#github.revoke(minted.token).catch(() => {});
      this.#answer(id, REFUSED);
      return;
    }
    this.#answer(id, answer._tag === "Inject" ? answer : REFUSED);
    // A token minted for a closed credential is now owed: revoke it.
    if (answer._tag !== "Inject") this.#run();
  }

  async #revoke(token: string): Promise<void> {
    const revoked = await Promise.race([
      this.#github.revoke(token).then(
        () => true,
        () => false,
      ),
      this.#clock.after(REVOKE_MS).then(() => false),
    ]);
    // Left owed: the next tick, or the next instance, revokes it again.
    if (revoked) await this.#apply({ _tag: "Revoked", token });
  }
}
