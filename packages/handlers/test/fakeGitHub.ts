// A GitHub at the HTTP layer that keeps a repo's state: its files on each branch, its commits and
// their authors, its refs, its PRs and their labels, and each token's rights. It answers what the
// repo routes ask, as GitHub would, and everything else as `support.ts`'s `github` does. So a
// test reads back what a route left on GitHub, cuts it after any call, and runs it again.
//
// As GitHub documents it, and what it assumes where it does not say:
// - A commit made through the API (`POST /git/commits`) is signed by GitHub and verified, its
//   committer `web-flow`, its author whoever's token made it: the App's bot for the installation's.
//   A seeded branch of a person's is unverified, committed by them; one of the bot's is as the API
//   makes it, unless the seed says `verified: false`, as a commit pushed with the bot's email is.
// - A branch in a REST path is one segment: `mergeloop%2Fconfig`. A bare slash is 404, as
//   GitHub's documentation for `GET /branches/{branch}` says to encode it.
// - `updateRefs` moves a ref only from its `beforeOid`; creating a ref that exists is 422
//   `Reference already exists`; `PATCH /git/refs` forces, as GitHub's does.
// - A submodule is a tree entry of mode `160000`, and GraphQL shows it as a `Commit`.
// - The user's listing (`/user/installations/1/repositories`), where a seed gives a listing, is
//   the repos a `ghu_` token reads: all but those the seed marks unread; else `support.ts`'s. GitHub's rate limit, labels' 403s and rulesets are a
//   test's faults.
import { createHash } from "node:crypto";
import type { Call, Scripted } from "./support.ts";

/** A file: its text, and its mode, `100644`, or `120000` for a symlink, whose text is its target. */
export interface File {
  readonly text: string;
  readonly mode?: "100644" | "120000" | "160000";
}

export interface Person {
  readonly login: string;
  readonly type: "User" | "Bot";
}

export interface Pull {
  readonly number: number;
  readonly head: string;
  readonly base: string;
  title: string;
  body: string;
  readonly user: Person;
  open: boolean;
  /** From a fork: its head is another repo's branch of the same name. */
  readonly cross?: boolean;
  /** A draft: none by default. */
  readonly draft?: boolean;
  /** The stack it is a layer of, by the stack's number: none by default. */
  readonly stack?: number;
  readonly labels: Set<string>;
}

/** What a token may do on the repo, as `/repos/{repo}` says it. */
export interface Rights {
  readonly pull: boolean;
  readonly triage: boolean;
  readonly push: boolean;
  readonly admin: boolean;
}

export const READ: Rights = { pull: true, triage: false, push: false, admin: false };
export const TRIAGE: Rights = { pull: true, triage: true, push: false, admin: false };
export const WRITE: Rights = { pull: true, triage: true, push: true, admin: false };
export const ADMIN: Rights = { pull: true, triage: true, push: true, admin: true };

/** The App's bot, as GitHub names it: the test App's slug is `mp`. */
export const BOT: Person = { login: "mp[bot]", type: "Bot" };

/** The installation token the fake mints for installation `id`. */
export const installationToken = (id: number) => `ghs_FAKE0installation${id}0token`;

const sha = (s: string) => createHash("sha1").update(s).digest("hex");

interface Commit {
  readonly tree: string;
  readonly parents: ReadonlyArray<string>;
  readonly author: Person;
  /** Who GitHub says committed it: `web-flow` for one made through the API. */
  readonly committer: string;
  /** GitHub signed it and verified the signature. */
  readonly verified: boolean;
  readonly message: string;
}

export interface RepoSeed {
  /** The default branch's files. */
  readonly files?: Record<string, File>;
  /** Other branches: their files, and who made their head commit. */
  readonly branches?: Record<
    string,
    {
      readonly files: Record<string, File>;
      readonly by: Person;
      /** Made through the API, signed: by default, as the bot's are. */
      readonly verified?: boolean;
      /**
       * MergeLoop recorded its head as its own push to this branch: by default, a bot's branch the
       * API made. `false` for one MergeLoop never recorded here.
       */
      readonly made?: boolean;
    }
  >;
  readonly pulls?: ReadonlyArray<
    Omit<Pull, "labels" | "open"> & { labels?: ReadonlyArray<string> }
  >;
  /** Each token's rights; one not named reads and pushes. GitHub takes each token named. */
  readonly rights?: Record<string, Rights>;
  /** Which repository `o/r` is: 501 by default, another after its name is reused. */
  readonly repoId?: number;
  /** Other repos of `o`, by name, by their ids: the open-PRs query answers each with `o/r`'s PRs. */
  readonly ids?: Record<string, number>;
  /** The installation's repos, as `/installation/repositories` lists them: `o/r` and `o/secret`. */
  readonly listing?: ReadonlyArray<{
    readonly id: number;
    readonly full_name: string;
    readonly private: boolean;
    /** No user reads it. */
    readonly unread?: boolean;
  }>;
  /** The listing's `total_count`, if not its length. */
  readonly total?: number;
}

/** A failure the fake answers in place of `call`'s answer, or `undefined` to answer it. */
export type Fault = (call: Call, writes: number) => Scripted | undefined;

export class FakeGitHub {
  readonly owner = "o";
  readonly name = "r";
  readonly repoId: number;
  readonly ids: Record<string, number>;
  readonly blobs = new Map<string, string>();
  readonly trees = new Map<string, Map<string, File>>();
  readonly commits = new Map<string, Commit>();
  readonly refs = new Map<string, string>();
  readonly pulls: Array<Pull> = [];
  readonly rights: Record<string, Rights>;
  readonly listing: NonNullable<RepoSeed["listing"]>;
  /** Whether the test gave the listing: only then does the fake answer the user's listing. */
  readonly listed: boolean;
  readonly total: number | undefined;
  /** Every call, in order, with the token it carried. */
  readonly calls: Array<Call> = [];
  /** The writes that went through: the calls that changed something on GitHub. */
  writes = 0;
  /** After this many calls, every call fails, unsent, as a Worker stopped there would leave it. */
  cutAt: number | undefined;
  fault: Fault | undefined;
  private commitN = 0;

  constructor(seed: RepoSeed = {}) {
    this.rights = seed.rights ?? {};
    this.repoId = seed.repoId ?? 501;
    this.ids = seed.ids ?? {};
    this.listing = seed.listing ?? [
      { id: 501, full_name: "o/r", private: false },
      { id: 502, full_name: "o/secret", private: true, unread: true },
    ];
    this.total = seed.total;
    this.listed = seed.listing !== undefined;
    const ada: Person = { login: "ada", type: "User" };
    const root = this.commit(seed.files ?? {}, [], ada, "first", "ada", false);
    this.refs.set("main", root);
    for (const [branch, b] of Object.entries(seed.branches ?? {})) {
      const api = b.verified ?? b.by.type === "Bot";
      const sha = this.commit(b.files, [root], b.by, "theirs", api ? "web-flow" : b.by.login, api);
      this.refs.set(branch, sha);
      if (b.made ?? (api && b.by.login === BOT.login)) this.made.push([branch, sha]);
    }
    for (const p of seed.pulls ?? []) {
      this.pulls.push({ ...p, open: true, labels: new Set(p.labels ?? []) });
    }
  }

  private tree(files: Map<string, File>): string {
    const id = sha(JSON.stringify([...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1))));
    this.trees.set(id, new Map(files));
    return id;
  }

  private commit(
    files: Record<string, File>,
    parents: ReadonlyArray<string>,
    author: Person,
    message: string,
    committer: string,
    verified: boolean,
  ): string {
    const tree = this.tree(new Map(Object.entries(files)));
    const id = `c${++this.commitN}`;
    this.commits.set(id, { tree, parents, author, message, committer, verified });
    return id;
  }

  /** `branch`'s head commit. */
  headOf(branch: string): Commit | undefined {
    const head = this.refs.get(branch);
    return head === undefined ? undefined : this.commits.get(head);
  }

  /** The files of `branch`'s head, or `undefined` for no branch. */
  filesOf(branch: string): Map<string, File> | undefined {
    const head = this.refs.get(branch);
    if (head === undefined) return undefined;
    const c = this.commits.get(head);
    return c === undefined ? undefined : this.trees.get(c.tree);
  }

  /** Who made `branch`'s head commit. */
  authorOf(branch: string): Person | undefined {
    const head = this.refs.get(branch);
    return head === undefined ? undefined : this.commits.get(head)?.author;
  }

  openPulls(head?: string): Array<Pull> {
    return this.pulls.filter((p) => p.open && (head === undefined || p.head === head));
  }

  /** Who a token is. */
  private who(token: string): Person {
    if (token.startsWith("ghs_FAKE0installation")) return BOT;
    return { login: token.replace(/^gh[pu]_/, ""), type: "User" };
  }

  private rightsOf(token: string): Rights | undefined {
    if (token.startsWith("ghs_FAKE0installation")) return undefined;
    return this.rights[token] ?? WRITE;
  }

  private canWrite(token: string): boolean {
    const r = this.rightsOf(token);
    return r === undefined || r.push;
  }

  private canTriage(token: string): boolean {
    const r = this.rightsOf(token);
    return r === undefined || r.triage || r.push;
  }

  /** An object at `rev:path`, as GraphQL's `object(expression:)` shows it. */
  private objectAt(expr: string): unknown {
    const i = expr.indexOf(":");
    const rev = expr.slice(0, i);
    const path = expr.slice(i + 1);
    const branch = rev === "HEAD" ? "main" : rev.replace(/^refs\/heads\//, "");
    const files = this.filesOf(branch);
    if (files === undefined) return null;
    const file = files.get(path);
    if (file?.mode === "160000") return { __typename: "Commit" };
    if (file !== undefined) return { __typename: "Blob", text: file.text };
    const prefix = `${path}/`;
    const entries = new Map<string, number>();
    for (const [p, f] of files) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash >= 0) entries.set(rest.slice(0, slash), 0o040000);
      else entries.set(rest, f.mode === undefined ? 0o100644 : Number.parseInt(f.mode, 8));
    }
    if (entries.size === 0) return null;
    return {
      __typename: "Tree",
      entries: [...entries].map(([name, mode]) => ({ name, mode })),
    };
  }

  private pullJson(p: Pull) {
    return {
      number: p.number,
      html_url: `https://github.com/o/r/pull/${p.number}`,
      title: p.title,
      body: p.body,
      user: p.user,
      head: { ref: p.head, sha: this.refs.get(p.head) ?? "" },
      base: { ref: p.base },
      state: p.open ? "open" : "closed",
    };
  }

  private graphql(call: Call): Scripted {
    const { query, variables } = JSON.parse(call.body) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const ok = (data: unknown): Scripted => [200, "", JSON.stringify({ data })];
    const main = this.filesOf("main") ?? new Map<string, File>();
    const head = { name: "main", target: { oid: this.refs.get("main") } };
    if (query.includes("c0: file(path:")) {
      const at = (path: string) => {
        const f = main.get(path);
        return f === undefined ? null : { object: { text: f.text } };
      };
      return ok({
        repository: {
          defaultBranchRef: {
            ...head,
            target: {
              ...head.target,
              c0: at(".mergeloop/mergeloop.yml"),
              c1: at(".mergepatrol/mergepatrol.yml"),
            },
          },
        },
      });
    }
    if (query.includes("file(path: $path)")) {
      const o = this.objectAt(`HEAD:${variables.path as string}`) as { text?: string } | null;
      const file =
        o !== null && "text" in o
          ? { object: { text: o.text } }
          : o === null
            ? null
            : { object: {} };
      return ok({
        repository: { defaultBranchRef: { ...head, target: { ...head.target, file } } },
      });
    }
    if (query.includes("object(expression: $expr)")) {
      const o = this.objectAt(variables.expr as string) as {
        __typename: string;
        text?: string;
      } | null;
      return ok({
        repository: {
          object: o?.__typename === "Blob" ? { text: o.text } : o === null ? null : {},
        },
      });
    }
    if (query.includes("updateRefs(")) {
      const v = variables as {
        repo: string;
        updates: Array<{ name: string; beforeOid: string; afterOid: string }>;
      };
      if (!this.canWrite(call.token)) {
        return [200, "", JSON.stringify({ errors: [{ message: "Resource not accessible" }] })];
      }
      const moves = v.updates.map((u) => [u.name.replace(/^refs\/heads\//, ""), u] as const);
      if (
        v.repo !== `R_${this.repoId}` ||
        moves.some(([b, u]) => this.refs.get(b) !== u.beforeOid)
      ) {
        return [
          200,
          "",
          JSON.stringify({ errors: [{ message: "A ref was not at its expected oid" }] }),
        ];
      }
      for (const [b, u] of moves) this.refs.set(b, u.afterOid);
      this.writes++;
      return ok({ updateRefs: { clientMutationId: null } });
    }
    if (query.includes("pullRequests(headRefName: $head")) {
      const repository: Record<string, unknown> = {
        defaultBranchRef: head,
        pullRequests: {
          nodes: this.openPulls(variables.head as string).map((p) => ({
            number: p.number,
            url: `https://github.com/o/r/pull/${p.number}`,
            isCrossRepository: p.cross === true,
            baseRefName: p.base,
            headRefOid: this.refs.get(p.head) ?? "",
            author: { __typename: p.user.type, login: p.user.login.replace(/\[bot\]$/, "") },
          })),
        },
      };
      for (const m of query.matchAll(/o(\d+): object\(expression: ("(?:[^"\\]|\\.)*")\)/g)) {
        repository[`o${m[1]}`] = this.objectAt(JSON.parse(m[2] as string) as string);
      }
      return ok({ repository });
    }
    const node = (p: Pull) => ({
      number: p.number,
      state: p.open ? "OPEN" : "CLOSED",
      title: p.title,
      body: p.body,
      isDraft: p.draft === true,
      isCrossRepository: false,
      reviewDecision: null,
      baseRefName: p.base,
      headRefName: p.head,
      headRefOid: this.refs.get(p.head) ?? "h",
      labels: { nodes: [...p.labels].map((name) => ({ name })) },
      files: { nodes: [] },
      stack: p.stack === undefined ? null : { number: p.stack, baseRefName: p.base },
      url: `https://github.com/o/r/pull/${p.number}`,
      createdAt: "2026-12-01T00:00:00Z",
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      author: { __typename: p.user.type, login: p.user.login, avatarUrl: "" },
      latestOpinionatedReviews: { nodes: [] },
      reviewRequests: { nodes: [] },
      commits: { nodes: [] },
    });
    // The open PRs, in the order seeded: GitHub's by when each was last updated.
    if (query.includes("pullRequests(states: OPEN")) {
      const open = this.pulls.filter((p) => p.open);
      // The repository GitHub answers for under the name asked: `o/r` itself, or another of `ids`.
      const name = variables.name as string;
      const databaseId = name === this.name ? this.repoId : (this.ids[name] ?? null);
      return ok({
        repository: {
          databaseId,
          pullRequests: { nodes: open.slice(0, variables.limit as number).map(node) },
        },
      });
    }
    if (query.includes("pullRequest(number:")) {
      const p = this.pulls.find((x) => x.number === (variables.number as number));
      if (p === undefined) return ok({ repository: { pullRequest: null } });
      return ok({ repository: { pullRequest: node(p) } });
    }
    return [500, "", `{"message":"the fake has no answer for this query"}`];
  }

  /** The repo's answer to `call`, or `undefined` when it is none of the repo's. */
  answer(call: Call): Scripted | undefined {
    const json = (status: number, body: unknown): Scripted => [status, "", JSON.stringify(body)];
    const path = call.path;
    const method = call.method;
    const base = `/repos/${this.owner}/${this.name}`;
    const body = () => JSON.parse(call.body) as Record<string, unknown>;
    const wrote = <A>(a: A): A => {
      this.writes++;
      return a;
    };

    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      const id = Number(path.split("/")[3]);
      return json(201, { token: installationToken(id), expires_at: "2099-01-01T00:00:00Z" });
    }
    if (method === "GET" && path === "/app") return json(200, { slug: "mp" });
    if (method === "GET" && path.startsWith("/installation/repositories")) {
      const repos =
        call.token === installationToken(1)
          ? this.listing.map((r) => ({ ...r, node_id: `R_${r.id}` }))
          : [];
      return json(200, { total_count: this.total ?? repos.length, repositories: repos });
    }
    if (method === "GET" && path === "/rate_limit" && this.rights[call.token] !== undefined) {
      return json(200, {});
    }
    if (method === "POST" && path === "/graphql") return this.graphql(call);
    if (
      method === "GET" &&
      this.listed &&
      path.startsWith("/user/installations/1/repositories") &&
      call.token.startsWith("ghu_")
    ) {
      const repos = this.listing.filter((r) => r.unread !== true).map(({ unread: _, ...r }) => r);
      const page = Number(new URL(`http://x${path}`).searchParams.get("page") ?? "1");
      return json(200, {
        total_count: repos.length,
        repositories: repos.slice((page - 1) * 100, page * 100),
      });
    }
    // As the installation, the repo; as a caller the test gave rights, those. Any other caller
    // is `support.ts`'s: it reads and pushes if GitHub takes its token.
    if (method === "GET" && path === base) {
      const mine = call.token.startsWith("ghs_FAKE0installation");
      const r = this.rights[call.token];
      if (!mine && r === undefined) return undefined;
      return json(200, {
        id: this.repoId,
        node_id: `R_${this.repoId}`,
        full_name: "o/r",
        private: false,
        ...(r === undefined ? {} : { permissions: r }),
      });
    }
    if (!path.startsWith(`${base}/`)) return undefined;
    const rest = path.slice(base.length);

    if (method === "GET" && rest.startsWith("/pulls?")) {
      const q = new URLSearchParams(rest.slice("/pulls?".length));
      const head = (q.get("head") ?? "").replace(/^o:/, "");
      return json(
        200,
        // Newest first, as GitHub lists them.
        this.openPulls(head)
          .filter((p) => p.cross !== true)
          .reverse()
          .map((p) => this.pullJson(p)),
      );
    }
    // A stack's layers, bottom to top, open or not: the open ones are what the client keeps.
    const stackPath = /^\/stacks\/(\d+)$/.exec(rest);
    if (method === "GET" && stackPath !== null) {
      const layers = this.pulls.filter((p) => p.stack === Number(stackPath[1]));
      if (layers.length === 0) return json(404, { message: "Not Found" });
      return json(200, {
        pull_requests: layers.map((p) => ({ number: p.number, state: p.open ? "open" : "closed" })),
      });
    }
    if (method === "GET" && rest.startsWith("/branches/")) {
      const raw = rest.slice("/branches/".length);
      // One segment: a bare slash names no branch.
      if (raw.includes("/")) return json(404, { message: "Not Found" });
      const branch = decodeURIComponent(raw);
      const c = this.headOf(branch);
      if (c === undefined) return json(404, { message: "Branch not found" });
      return json(200, {
        name: branch,
        commit: {
          sha: this.refs.get(branch),
          author: c.author,
          committer: { login: c.committer },
          commit: {
            verification: { verified: c.verified, reason: c.verified ? "valid" : "unsigned" },
          },
        },
      });
    }
    if (method === "GET" && rest.startsWith("/git/ref/heads/")) {
      const head = this.refs.get(rest.slice("/git/ref/heads/".length));
      return head === undefined
        ? json(404, { message: "Not Found" })
        : json(200, { object: { sha: head } });
    }
    if (method === "GET" && rest.startsWith("/git/commits/")) {
      const c = this.commits.get(rest.slice("/git/commits/".length));
      return c === undefined
        ? json(404, {})
        : json(200, { tree: { sha: c.tree }, message: c.message });
    }
    const writer = this.canWrite(call.token);
    if (method === "POST" && rest === "/git/blobs") {
      if (!writer) return json(403, { message: "Resource not accessible" });
      const text = Buffer.from(body().content as string, "base64").toString("utf8");
      const id = sha(`blob ${text}`);
      this.blobs.set(id, text);
      return json(201, { sha: id });
    }
    if (method === "POST" && rest === "/git/trees") {
      if (!writer) return json(403, { message: "Resource not accessible" });
      const b = body() as {
        base_tree: string;
        tree: Array<{ path: string; mode: string; sha: string | null }>;
      };
      const files = new Map(this.trees.get(b.base_tree) ?? []);
      for (const e of b.tree) {
        if (e.sha === null) files.delete(e.path);
        else files.set(e.path, { text: this.blobs.get(e.sha) ?? "", mode: e.mode as "100644" });
      }
      return json(201, { sha: this.tree(files) });
    }
    if (method === "POST" && rest === "/git/commits") {
      if (!writer) return json(403, { message: "Resource not accessible" });
      const b = body() as { message: string; tree: string; parents: Array<string> };
      const id = `c${++this.commitN}`;
      // Made through the API: GitHub signs it, as `web-flow`, only for the App's own token. A
      // person's commit made with their token is theirs, unsigned.
      const app = call.token.startsWith("ghs_FAKE0installation");
      this.commits.set(id, {
        tree: b.tree,
        parents: b.parents,
        author: this.who(call.token),
        committer: app ? "web-flow" : this.who(call.token).login,
        verified: app,
        message: b.message,
      });
      return json(201, { sha: id });
    }
    if (method === "PATCH" && rest.startsWith("/git/refs/heads/")) {
      if (!writer) return json(403, { message: "Resource not accessible" });
      const branch = rest.slice("/git/refs/heads/".length);
      if (!this.refs.has(branch)) return json(422, { message: "Reference does not exist" });
      return wrote(this.refs.set(branch, body().sha as string) && json(200, {}));
    }
    if (method === "POST" && rest === "/git/refs") {
      if (!writer) return json(403, { message: "Resource not accessible" });
      const b = body() as { ref: string; sha: string };
      const branch = b.ref.replace(/^refs\/heads\//, "");
      if (this.refs.has(branch)) return json(422, { message: "Reference already exists" });
      return wrote(this.refs.set(branch, b.sha) && json(201, { ref: b.ref }));
    }
    if (method === "POST" && rest === "/pulls") {
      if (!writer) return json(403, { message: "Resource not accessible" });
      const b = body() as { title: string; body: string; head: string; base: string };
      if (this.openPulls(b.head).some((p) => p.base === b.base && p.cross !== true)) {
        return json(422, {
          message: "Validation Failed",
          errors: [{ message: `A pull request already exists for o:${b.head}.` }],
        });
      }
      const p: Pull = {
        number: 100 + this.pulls.length,
        head: b.head,
        base: b.base,
        title: b.title,
        body: b.body,
        user: this.who(call.token),
        open: true,
        labels: new Set(),
      };
      this.pulls.push(p);
      return wrote(json(201, this.pullJson(p)));
    }
    const merge = /^\/pulls\/(\d+)\/merge$/.exec(rest);
    if (method === "PUT" && merge !== null) {
      if (!writer) return json(403, { message: "Resource not accessible" });
      const p = this.pulls.find((x) => x.number === Number(merge[1]));
      if (p === undefined || !p.open) return json(405, { message: "not mergeable" });
      const b = body() as { commit_title?: string; commit_message?: string };
      const sha = this.squash(p, b.commit_title ?? p.title, b.commit_message ?? "");
      return wrote(json(200, { sha, merged: true }));
    }
    const pullPath = /^\/pulls\/(\d+)$/.exec(rest);
    if (method === "PATCH" && pullPath !== null) {
      const p = this.pulls.find((x) => x.number === Number(pullPath[1]));
      if (p === undefined) return json(404, {});
      if (!writer && p.user.login !== this.who(call.token).login) return json(403, {});
      const b = body() as { title: string; body: string };
      p.title = b.title;
      p.body = b.body;
      return wrote(json(200, this.pullJson(p)));
    }
    const labelsPath = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(rest);
    if (labelsPath !== null) {
      const p = this.pulls.find((x) => x.number === Number(labelsPath[1]));
      if (p === undefined) return json(404, {});
      if (!this.canTriage(call.token)) {
        return json(403, { message: "Must have admin rights to Repository." });
      }
      if (method === "POST") {
        for (const l of body().labels as Array<string>) p.labels.add(l);
        return wrote(
          json(
            200,
            [...p.labels].map((name) => ({ name })),
          ),
        );
      }
      if (method === "DELETE") {
        const label = decodeURIComponent(labelsPath[2] ?? "");
        if (!p.labels.delete(label)) return json(404, { message: "Label does not exist" });
        return wrote(json(200, []));
      }
    }
    return undefined;
  }

  /** As `answer`, through the fault and the cut, and recording the call. */
  serve(call: Call, otherwise: (call: Call) => Scripted): Scripted {
    if (this.cutAt !== undefined && this.calls.length >= this.cutAt) {
      throw new Error(`the Worker stopped after ${this.cutAt} calls`);
    }
    this.calls.push(call);
    const fault = this.fault?.(call, this.writes);
    if (fault !== undefined) return fault;
    return this.answer(call) ?? otherwise(call);
  }

  /**
   * A squash-merge of PR `p` into its base, by a person: one commit of its head's tree on the base,
   * authored by the PR's author, committed and signed by GitHub (`web-flow`), with the message the
   * merger chose. The PR is closed. Its sha.
   */
  squash(p: Pull, title: string, message: string): string {
    const head = this.headOf(p.head);
    const id = `c${++this.commitN}`;
    this.commits.set(id, {
      tree: head?.tree ?? "",
      parents: [this.refs.get(p.base) ?? ""],
      author: p.user,
      committer: "web-flow",
      verified: true,
      message: `${title}\n\n${message}`,
    });
    this.refs.set(p.base, id);
    p.open = false;
    return id;
  }

  /** The bot's seeded branches MergeLoop recorded as its own pushes: `branch sha`. */
  readonly made: Array<readonly [string, string]> = [];

  /** What GitHub shows of the change routes make: branches with their files and authors, PRs. */
  shown() {
    const branches = [...this.refs.keys()].sort().map((b) => ({
      branch: b,
      by: this.authorOf(b)?.login,
      verified: this.headOf(b)?.verified === true,
      files: Object.fromEntries([...(this.filesOf(b) ?? new Map())].map(([p, f]) => [p, f.text])),
    }));
    const pulls = this.pulls.map((p) => ({
      number: p.number,
      head: p.head,
      open: p.open,
      by: p.user.login,
      title: p.title,
      body: p.body,
      labels: [...p.labels].sort(),
    }));
    return { branches, pulls };
  }
}
