// A run's tokens, held for the gate to inject: minted when its window first needs one, kept in the
// runner's storage, revoked when the window closes. The container never holds one: the gate adds it
// to the request it sends upstream.
//
// A token is minted for the job's repository alone, `contents: read` or `contents: write`, and kept
// before it is handed to the gate. A window's close is kept before its token is revoked, so a token
// whose window closed is never injected again, whatever happens to the revoke:
// - revoked (or GitHub already refuses it, a 401): its row is deleted;
// - the revoke fails, or takes past `REVOKE_MS`: its row stays, owed, and every `sweep` (the
//   runner's alarm) revokes it again, until one does, or until it expires and GitHub takes it no
//   more, when its row is deleted with no call.
//
// A window that closes while its token is being minted gets the token kept as owed and revoked as
// the mint lands: never handed over.
//
// The Rust's job held its read token itself and revoked it once it had fetched, failing the job if
// the revoke failed. Here the token stays in the runner; a failed revoke fails nothing, it is owed.
import type { Credential } from "./rows.ts";

/** The longest a revoke is waited for, before it is left owed. */
export const REVOKE_MS = 10_000;

/** A token held for a run. `owed`: its window closed, and its revoke has yet to succeed. */
export interface Held {
  readonly credential: Credential;
  readonly token: string;
  /** When GitHub stops taking it, in ms. */
  readonly expiresAt: number;
  readonly owed: boolean;
}

/** The runner's storage of one run's tokens. */
export interface Store {
  readonly get: (credential: Credential) => Promise<Held | undefined>;
  readonly put: (held: Held) => Promise<void>;
  readonly delete: (credential: Credential) => Promise<void>;
  readonly all: () => Promise<ReadonlyArray<Held>>;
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

/** A token asked for after its window closed. */
export class Closed extends Error {
  constructor(credential: Credential) {
    super(`the ${credential} window is closed`);
  }
}

/** What a close or a sweep did with a token. */
export type Revoked = "revoked" | "expired" | "owed" | "none";

export class Tokens {
  readonly #store: Store;
  readonly #github: GitHub;
  readonly #clock: Clock;
  readonly #minting = new Map<Credential, Promise<string>>();
  readonly #closed = new Set<Credential>();

  constructor(store: Store, github: GitHub, clock: Clock) {
    this.#store = store;
    this.#github = github;
    this.#clock = clock;
  }

  /** The token to inject for `credential`, its window open: the one kept, or one minted now. */
  async tokenFor(credential: Credential): Promise<string> {
    if (this.#closed.has(credential)) throw new Closed(credential);
    const held = await this.#store.get(credential);
    if (held?.owed === true) throw new Closed(credential);
    if (held !== undefined && held.expiresAt > this.#clock.now()) return held.token;
    const minting = this.#minting.get(credential) ?? this.#mint(credential);
    this.#minting.set(credential, minting);
    try {
      return await minting;
    } finally {
      this.#minting.delete(credential);
    }
  }

  async #mint(credential: Credential): Promise<string> {
    const { token, expiresAt } = await this.#github.mint({ contents: credential });
    // Its window closed while it was minted: kept as owed, revoked, and never handed over.
    const closed = this.#closed.has(credential);
    await this.#store.put({ credential, token, expiresAt, owed: closed });
    if (closed) {
      await this.#revoke({ credential, token, expiresAt, owed: true });
      throw new Closed(credential);
    }
    return token;
  }

  /** Closes `credential`'s window: its token is never handed over again, and is revoked. */
  async close(credential: Credential): Promise<Revoked> {
    this.#closed.add(credential);
    const held = await this.#store.get(credential);
    if (held === undefined) return "none";
    const owed = { ...held, owed: true };
    if (!held.owed) await this.#store.put(owed);
    return this.#revoke(owed);
  }

  /** Revokes every token owed: what the runner's alarm does. */
  async sweep(): Promise<ReadonlyArray<Revoked>> {
    const out: Array<Revoked> = [];
    for (const held of await this.#store.all()) if (held.owed) out.push(await this.#revoke(held));
    return out;
  }

  async #revoke(held: Held): Promise<Revoked> {
    if (held.expiresAt <= this.#clock.now()) {
      await this.#store.delete(held.credential);
      return "expired";
    }
    const revoked = await Promise.race([
      this.#github.revoke(held.token).then(
        () => true,
        () => false,
      ),
      this.#clock.after(REVOKE_MS).then(() => false),
    ]);
    if (!revoked) return "owed";
    await this.#store.delete(held.credential);
    return "revoked";
  }
}
