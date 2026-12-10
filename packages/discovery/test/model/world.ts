// GitHub's side, small: accounts, each with at most one live installation of the App (an
// installation deleted and the App installed again is a new id), and repositories owned by an
// account, with a name unique in it, a visibility, and the config file on the default branch or
// not. An installation has all its account's repositories or a selection of them; it may be
// suspended. Written from what GitHub does, not from discovery's code.
//
// Every change says which deliveries GitHub would send, as the webhooks' table asks of them: an
// installation, or one repository of an installation, to be read again.
//
// A repository's former names answer for it (GitHub redirects them to `/repositories/{id}`) until
// another repository takes the name. One may be unreadable to GraphQL (forbidden, as under SAML):
// GitHub sends no delivery for that. An installation's listing may be broken (5xx each time), for
// the explorer's probes.

/** A seeded generator: mulberry32. */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<A>(xs: ReadonlyArray<A>): A | undefined {
    return xs.length === 0 ? undefined : xs[this.int(xs.length)];
  }
}

export interface Account {
  readonly id: number;
  login: string;
}

export interface Inst {
  readonly id: number;
  readonly account: number;
  deleted: boolean;
  suspended: boolean;
  /** All the account's repositories, or `selected`. */
  all: boolean;
  readonly selected: Set<number>;
  /** Its listing answers 502, every time: for a probe. */
  brokenListing?: boolean;
}

export interface Repo {
  readonly id: number;
  account: number;
  name: string;
  private: boolean;
  config: boolean;
  deleted: boolean;
  /** GraphQL will not show it: an error on its node, or (`silent`) a null node and none. */
  forbidden?: boolean;
  silent?: boolean;
  /** GraphQL answers `NOT_FOUND` for its node though the installation lists it. */
  unresolved?: boolean;
}

/** A delivery's ask, and for a repository's, the name its payload carried. */
export interface Delivery {
  readonly installationId: number;
  readonly repoId: number;
  readonly payloadName?: string;
}

const LOGINS = ["o1", "o2", "o3", "p1", "p2", "p3"];
const NAMES = ["a", "b", "c", "d", "e", "f", "g", "h"];

/** The App the world's installations are of. */
export const APP_ID = 42;

export class World {
  readonly accounts: Array<Account> = [];
  readonly insts: Array<Inst> = [];
  readonly repos: Array<Repo> = [];
  /** Former full names, each still answering for its repository. */
  readonly formerNames = new Map<string, number>();
  private nextInst = 100;
  private nextRepo = 1000;

  constructor(readonly rng: Rng) {}

  login(accountId: number): string {
    return this.accounts.find((a) => a.id === accountId)?.login ?? "?";
  }

  fullName(r: Repo): string {
    return `${this.login(r.account)}/${r.name}`;
  }

  liveInst(accountId: number): Inst | undefined {
    return this.insts.find((i) => i.account === accountId && !i.deleted);
  }

  inst(id: number): Inst | undefined {
    return this.insts.find((i) => i.id === id);
  }

  repo(id: number): Repo | undefined {
    return this.repos.find((r) => r.id === id);
  }

  /** Whether the installation has the repository now. */
  has(i: Inst, r: Repo): boolean {
    return !i.deleted && !r.deleted && r.account === i.account && (i.all || i.selected.has(r.id));
  }

  /** The live installation that has the repository, suspended or not. */
  installationOf(r: Repo): Inst | undefined {
    const i = this.liveInst(r.account);
    return i !== undefined && this.has(i, r) ? i : undefined;
  }

  reposOf(i: Inst): Array<Repo> {
    return this.repos.filter((r) => this.has(i, r));
  }

  private repoAsk(r: Repo): Array<Delivery> {
    const i = this.installationOf(r);
    return i === undefined
      ? []
      : [{ installationId: i.id, repoId: r.id, payloadName: this.fullName(r) }];
  }

  /** The repository GitHub calls `fullName` now, or called it last. */
  byName(fullName: string): Repo | undefined {
    const now = this.repos.find((r) => !r.deleted && this.fullName(r) === fullName);
    if (now !== undefined) return now;
    const id = this.formerNames.get(fullName);
    return id === undefined ? undefined : this.repo(id);
  }

  /** `r` is about to lose its full name: the old one answers for it. */
  private remember(r: Repo) {
    this.formerNames.set(this.fullName(r), r.id);
  }

  /** A repository takes `fullName`: it no longer answers for another. */
  private claim(r: Repo) {
    this.formerNames.delete(this.fullName(r));
  }

  private nameFree(account: number, name: string): boolean {
    return !this.repos.some((r) => !r.deleted && r.account === account && r.name === name);
  }

  /** The first installation: an account with a repository or two. */
  seed(): Array<Delivery> {
    return [...this.newAccount(), ...this.newAccount()];
  }

  private newAccount(): Array<Delivery> {
    const login = LOGINS.find((l) => !this.accounts.some((a) => a.login === l));
    if (login === undefined) return [];
    const account = { id: this.accounts.length + 1, login };
    this.accounts.push(account);
    const out: Array<Delivery> = [];
    // Now and then an account with more repositories than one read takes at the model's sizes.
    for (const name of NAMES.slice(0, this.rng.chance(0.2) ? 7 : 1 + this.rng.int(3))) {
      this.repos.push({
        id: this.nextRepo++,
        account: account.id,
        name,
        private: this.rng.chance(0.5),
        config: this.rng.chance(0.5),
        deleted: false,
      });
    }
    out.push(...this.install(account.id));
    return out;
  }

  private install(accountId: number): Array<Delivery> {
    if (this.liveInst(accountId) !== undefined) return [];
    const inst: Inst = {
      id: this.nextInst++,
      account: accountId,
      deleted: false,
      suspended: false,
      all: this.rng.chance(0.6),
      selected: new Set(),
    };
    if (!inst.all) {
      for (const r of this.repos) {
        if (r.account === accountId && !r.deleted && this.rng.chance(0.6)) inst.selected.add(r.id);
      }
    }
    this.insts.push(inst);
    return [{ installationId: inst.id, repoId: 0 }];
  }

  /** One change on GitHub's side, and what it delivers. */
  change(): { readonly what: string; readonly deliveries: Array<Delivery> } {
    const rng = this.rng;
    const live = this.repos.filter((r) => !r.deleted);
    const r = rng.pick(live);
    const instAsk = (i: Inst | undefined): Array<Delivery> =>
      i === undefined ? [] : [{ installationId: i.id, repoId: 0 }];
    switch (rng.int(15)) {
      case 0:
        return { what: "new account", deliveries: this.newAccount() };
      case 1: {
        const a = rng.pick(this.accounts);
        return { what: "install", deliveries: a === undefined ? [] : this.install(a.id) };
      }
      case 2: {
        const i = rng.pick(this.insts.filter((i) => !i.deleted));
        if (i === undefined) return { what: "-", deliveries: [] };
        i.deleted = true;
        return { what: `uninstall ${i.id}`, deliveries: instAsk(i) };
      }
      case 3: {
        const i = rng.pick(this.insts.filter((i) => !i.deleted));
        if (i === undefined) return { what: "-", deliveries: [] };
        i.suspended = !i.suspended;
        return { what: `suspend ${i.id} ${i.suspended}`, deliveries: instAsk(i) };
      }
      case 4: {
        const a = rng.pick(this.accounts);
        const login = rng.pick(LOGINS.filter((l) => !this.accounts.some((x) => x.login === l)));
        if (a === undefined || login === undefined) return { what: "-", deliveries: [] };
        for (const x of this.repos) if (x.account === a.id && !x.deleted) this.remember(x);
        a.login = login;
        for (const x of this.repos) if (x.account === a.id && !x.deleted) this.claim(x);
        return {
          what: `account ${a.id} renamed ${login}`,
          deliveries: instAsk(this.liveInst(a.id)),
        };
      }
      case 5: {
        // Repositories added to or taken out of a selection.
        const i = rng.pick(this.insts.filter((i) => !i.deleted));
        if (i === undefined) return { what: "-", deliveries: [] };
        const candidate = rng.pick(this.repos.filter((x) => x.account === i.account && !x.deleted));
        if (rng.chance(0.2)) i.all = !i.all;
        else if (candidate !== undefined) {
          if (i.selected.has(candidate.id)) i.selected.delete(candidate.id);
          else i.selected.add(candidate.id);
        }
        return { what: `selection of ${i.id}`, deliveries: instAsk(i) };
      }
      case 6: {
        const a = rng.pick(this.accounts);
        const name = rng.pick(NAMES);
        if (a === undefined || name === undefined || !this.nameFree(a.id, name)) {
          return { what: "-", deliveries: [] };
        }
        const repo: Repo = {
          id: this.nextRepo++,
          account: a.id,
          name,
          private: rng.chance(0.5),
          config: rng.chance(0.5),
          deleted: false,
        };
        this.repos.push(repo);
        this.claim(repo);
        const i = this.liveInst(a.id);
        if (i !== undefined && !i.all && rng.chance(0.5)) i.selected.add(repo.id);
        // Its first push, to its default branch.
        return { what: `create ${repo.id}`, deliveries: this.repoAsk(repo) };
      }
      case 7: {
        if (r === undefined) return { what: "-", deliveries: [] };
        const before = this.repoAsk(r);
        r.deleted = true;
        return { what: `delete ${r.id}`, deliveries: before };
      }
      case 8: {
        // Deleted and made again under the same name: a new id.
        if (r === undefined) return { what: "-", deliveries: [] };
        const before = this.repoAsk(r);
        r.deleted = true;
        const again: Repo = { ...r, id: this.nextRepo++, deleted: false, config: rng.chance(0.5) };
        this.repos.push(again);
        this.claim(again);
        const i = this.liveInst(r.account);
        if (i?.selected.has(r.id)) i.selected.add(again.id);
        return {
          what: `recreate ${r.id} as ${again.id}`,
          deliveries: [...before, ...this.repoAsk(again)],
        };
      }
      case 9: {
        const name = rng.pick(NAMES);
        if (r === undefined || name === undefined || !this.nameFree(r.account, name)) {
          return { what: "-", deliveries: [] };
        }
        this.remember(r);
        r.name = name;
        this.claim(r);
        return { what: `rename ${r.id} ${name}`, deliveries: this.repoAsk(r) };
      }
      case 10: {
        const to = rng.pick(this.accounts.filter((a) => r !== undefined && a.id !== r.account));
        if (r === undefined || to === undefined || !this.nameFree(to.id, r.name)) {
          return { what: "-", deliveries: [] };
        }
        const from = this.installationOf(r);
        for (const i of this.insts) i.selected.delete(r.id);
        this.remember(r);
        r.account = to.id;
        this.claim(r);
        const into = this.liveInst(to.id);
        if (into !== undefined && !into.all && rng.chance(0.7)) into.selected.add(r.id);
        return {
          what: `transfer ${r.id} to ${to.id}`,
          deliveries: [...instAsk(from), ...instAsk(into), ...this.repoAsk(r)],
        };
      }
      case 14: {
        // GraphQL stops showing it, or shows it again: GitHub says nothing.
        if (r === undefined) return { what: "-", deliveries: [] };
        r.forbidden = !r.forbidden;
        r.silent = rng.chance(0.5);
        return { what: `forbidden ${r.id} ${r.forbidden}`, deliveries: [] };
      }
      case 11: {
        if (r === undefined) return { what: "-", deliveries: [] };
        r.private = !r.private;
        return { what: `visibility ${r.id}`, deliveries: this.repoAsk(r) };
      }
      default: {
        if (r === undefined) return { what: "-", deliveries: [] };
        r.config = !r.config;
        return { what: `config ${r.id} ${r.config}`, deliveries: this.repoAsk(r) };
      }
    }
  }
}
