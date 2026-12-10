// GitHub over HTTP, answering from the model: what the real `Installations` layer (and under it
// the transport, the App's JWT and the installation tokens) talks to. Written from GitHub's
// documented answers, not from discovery's code:
//
//   GET  /app/installations?per_page&page        JWT: the App's installations, suspended ones too
//   GET  /app/installations/{id}                 JWT: one, or 404
//   POST /app/installations/{id}/access_tokens   JWT: a token; 404 gone, 403 suspended
//   GET  /repos/{o}/{r}/installation             JWT: the installation that has it, or 404; a
//        former name answers 301 to `/repositories/{id}/installation`
//   GET  /installation/repositories?per_page&page  token: a page, with `total_count`
//   GET  /repos/{o}/{r}                          token: the repository if the token may read it
//        (the installation has it, or it is public), else 404; a former name answers 301
//   POST /graphql `nodes(ids:)`                  token: a node each, null with an error naming
//        it (`NOT_FOUND`, or `FORBIDDEN` for one GraphQL will not show), or null and no error
//
// A JWT of another App is answered as GitHub answers it: that App has none of these
// installations. A token GitHub never minted is a 401. Every request gets an index, and the
// run's plan may answer it otherwise (a status for a number of attempts, or the Worker dying),
// or act right after answering it. What GitHub showed is written down, in order (the ledger).
import { generateKeyPairSync } from "node:crypto";
import { App } from "@mergeloop/github";
import type * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Crash, probe } from "../support/db.ts";
import { APP_ID, type Inst, type Repo, type World } from "./world.ts";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** The App, signing with the run's key, as `appId`, over `http`. */
export const appLayer = (http: Layer.Layer<HttpClient.HttpClient>, appId = APP_ID) =>
  App.layer({ appId, privateKey: Redacted.make(PEM) }).pipe(Layer.provide(http));

export type Kind =
  | "appPage"
  | "installation"
  | "mint"
  | "owner"
  | "listing"
  | "repo"
  | "graphql"
  | "other";

/** A request GitHub got. */
export interface Request {
  readonly index: number;
  readonly kind: Kind;
  readonly method: string;
  readonly path: string;
  /** The installation it names, or whose token it carries. */
  readonly installationId?: number;
  /** Signed as the App: which. */
  readonly appId?: number;
}

/** What GitHub showed. `at`: the request's index. `app`: the App it answered. */
export type Fact =
  | {
      readonly kind: "installation";
      readonly at: number;
      readonly app: number;
      readonly installationId: number;
      /** The model's time of the run that asked. */
      readonly t: number;
      /** `undefined`: 404. */
      readonly account?: string;
      readonly suspended?: boolean;
    }
  | {
      readonly kind: "page";
      readonly at: number;
      readonly installationId: number;
      readonly total: number;
      readonly perPage: number;
      readonly page: number;
      readonly repos: ReadonlyArray<{ repoId: number; name: string; private: boolean }>;
    }
  | {
      readonly kind: "repo";
      readonly at: number;
      readonly installationId: number;
      /** The name asked for. */
      readonly asked: string;
      /** `undefined`, with no `movedTo`: 404. */
      readonly repoId?: number;
      readonly name?: string;
      readonly private?: boolean;
      /** The name answers for this repository now: GitHub's redirect. */
      readonly movedTo?: number;
    }
  | {
      readonly kind: "owner";
      readonly at: number;
      readonly app: number;
      readonly asked: string;
      readonly repoId?: number;
      /** `undefined`: 404. */
      readonly installationId?: number;
      /** The installation's account and suspension, as shown with it. */
      readonly account?: string;
      readonly suspended?: boolean;
    }
  | {
      readonly kind: "node";
      readonly at: number;
      readonly installationId: number;
      readonly repoId: number;
      readonly has: boolean | "missing" | "unreadable";
    };

/** How the plan answers a request instead. */
export type Fault =
  /** This status (and its headers) for this request and the next `times - 1` of the same call. */
  | { readonly status: number; readonly headers?: Record<string, string>; readonly times?: number }
  | { readonly crash: true };

export interface Plan {
  readonly at?: (r: Request) => Fault | undefined;
  /** Right after answering `r`. */
  readonly after?: (r: Request) => Effect.Effect<void>;
}

export interface Ledger {
  requests: number;
  readonly facts: Array<Fact>;
  readonly seen: Array<Request>;
}

export const newLedger = (): Ledger => ({ requests: 0, facts: [], seen: [] });

type Answer = readonly [status: number, body: unknown, headers?: Record<string, string>];

const API = "https://api.github.com";

const jwtApp = (token: string): number | undefined => {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString()) as {
      iss?: unknown;
    };
    return Number(payload.iss);
  } catch {
    return undefined;
  }
};

/** GitHub, over `world`, as `state` says for this run. */
export const githubHttp = (
  world: World,
  state: { ledger: Ledger; plan: Plan; now?: number },
  opts: { readonly configPaths: number } = { configPaths: 2 },
) => {
  const tokens = new Map<string, number>();
  let minted = 0;
  /** A fault that lasts several attempts: by its request's kind and path. */
  let lasting: { key: string; left: number; fault: Fault } | undefined;

  const info = (i: Inst) => ({
    id: i.id,
    account: {
      login: world.login(i.account),
      type: "Organization",
      avatar_url: `https://a/${i.account}`,
    },
    suspended_at: i.suspended ? "2026-01-01T00:00:00Z" : null,
  });
  const repoJson = (r: Repo) => ({
    id: r.id,
    node_id: `N_${r.id}`,
    full_name: world.fullName(r),
    private: r.private,
  });
  const readable = (i: Inst, r: Repo | undefined): r is Repo =>
    r !== undefined && !r.deleted && (world.has(i, r) || !r.private);

  const answer = (req: Request, url: URL, body: string, facts: Array<Fact>): Answer => {
    const p = url.pathname;
    const app = req.appId;
    const mine = app === APP_ID;
    let m: RegExpExecArray | null;
    if (req.kind === "appPage") {
      const per = Number(url.searchParams.get("per_page"));
      const page = Number(url.searchParams.get("page"));
      const live = mine ? world.insts.filter((i) => !i.deleted).sort((a, b) => a.id - b.id) : [];
      return [200, live.slice((page - 1) * per, page * per).map(info)];
    }
    if (req.kind === "installation") {
      const id = req.installationId ?? 0;
      const i = mine ? world.inst(id) : undefined;
      if (i === undefined || i.deleted) {
        facts.push({
          kind: "installation",
          at: req.index,
          app: app ?? 0,
          installationId: id,
          t: state.now ?? 0,
        });
        return [404, { message: "Not Found" }];
      }
      facts.push({
        kind: "installation",
        at: req.index,
        app: app ?? 0,
        installationId: id,
        t: state.now ?? 0,
        account: world.login(i.account),
        suspended: i.suspended,
      });
      return [200, info(i)];
    }
    if (req.kind === "mint") {
      const i = mine ? world.inst(req.installationId ?? 0) : undefined;
      if (i === undefined || i.deleted) return [404, { message: "Not Found" }];
      if (i.suspended) return [403, { message: "This installation has been suspended" }];
      const token = `ghs_${i.id}_${minted++}`;
      tokens.set(token, i.id);
      return [201, { token, expires_at: "2099-01-01T00:00:00Z" }];
    }
    if (req.kind === "owner") {
      const asked = decodeURIComponent(p.slice("/repos/".length, -"/installation".length));
      m = /^\/repositories\/(\d+)\/installation$/.exec(p);
      const repo = m !== null ? world.repo(Number(m[1])) : world.byName(asked);
      if (m === null && repo !== undefined && !repo.deleted && world.fullName(repo) !== asked) {
        return [
          301,
          { message: "Moved" },
          { location: `${API}/repositories/${repo.id}/installation` },
        ];
      }
      const i =
        mine && repo !== undefined && !repo.deleted ? world.installationOf(repo) : undefined;
      facts.push({
        kind: "owner",
        at: req.index,
        app: app ?? 0,
        asked: m !== null ? `#${m[1]}` : asked,
        repoId: repo?.id,
        installationId: i?.id,
        account: i === undefined ? undefined : world.login(i.account),
        suspended: i?.suspended,
      });
      // The installation as the App reads it, account and all: a sighting of it.
      return i === undefined ? [404, { message: "Not Found" }] : [200, info(i)];
    }
    // As an installation, by its token.
    const id = req.installationId;
    const inst = id === undefined ? undefined : world.inst(id);
    if (id === undefined || inst === undefined) return [401, { message: "Bad credentials" }];
    if (inst.deleted) return [401, { message: "Bad credentials" }];
    if (inst.suspended) return [403, { message: "This installation has been suspended" }];
    if (req.kind === "listing") {
      if (inst.brokenListing === true) return [502, "bad gateway"];
      const per = Number(url.searchParams.get("per_page"));
      const page = Number(url.searchParams.get("page"));
      const all = world.reposOf(inst).sort((a, b) => a.id - b.id);
      const rows = all.slice((page - 1) * per, page * per);
      facts.push({
        kind: "page",
        at: req.index,
        installationId: id,
        total: all.length,
        perPage: per,
        page,
        repos: rows.map((r) => ({ repoId: r.id, name: world.fullName(r), private: r.private })),
      });
      return [200, { total_count: all.length, repositories: rows.map(repoJson) }];
    }
    if (req.kind === "repo") {
      m = /^\/repositories\/(\d+)$/.exec(p);
      const asked = m !== null ? `#${m[1]}` : decodeURIComponent(p.slice("/repos/".length));
      // A repository blocked for everyone (a DMCA takedown): GitHub answers 451, and nothing.
      if (asked.includes("/dmca-")) return [451, { message: "Repository access blocked" }];
      const repo = m !== null ? world.repo(Number(m[1])) : world.byName(asked);
      if (m === null && repo !== undefined && !repo.deleted && world.fullName(repo) !== asked) {
        facts.push({ kind: "repo", at: req.index, installationId: id, asked, movedTo: repo.id });
        return [301, { message: "Moved" }, { location: `${API}/repositories/${repo.id}` }];
      }
      if (!readable(inst, repo)) {
        facts.push({ kind: "repo", at: req.index, installationId: id, asked });
        return [404, { message: "Not Found" }];
      }
      facts.push({
        kind: "repo",
        at: req.index,
        installationId: id,
        asked,
        repoId: repo.id,
        name: world.fullName(repo),
        private: repo.private,
      });
      return [200, repoJson(repo)];
    }
    if (req.kind === "graphql") {
      const { variables } = JSON.parse(body) as { variables: { ids: Array<string> } };
      const nodes: Array<unknown> = [];
      const errors: Array<unknown> = [];
      for (const [n, nodeId] of variables.ids.entries()) {
        const repoId = Number(nodeId.slice(2));
        const repo = world.repo(repoId);
        if (!readable(inst, repo) || repo.unresolved === true) {
          nodes.push(null);
          errors.push({ type: "NOT_FOUND", path: ["nodes", n], message: "Could not resolve" });
          facts.push({ kind: "node", at: req.index, installationId: id, repoId, has: "missing" });
        } else if (repo.forbidden === true) {
          nodes.push(null);
          // GitHub names the node in an error, or, for one it will not resolve, says nothing.
          if (repo.silent !== true) {
            errors.push({ type: "FORBIDDEN", path: ["nodes", n], message: "SAML enforcement" });
          }
          facts.push({
            kind: "node",
            at: req.index,
            installationId: id,
            repoId,
            has: "unreadable",
          });
        } else {
          const files: Record<string, unknown> = {};
          for (let f = 0; f < opts.configPaths; f++) {
            files[`f${f}`] = repo.config && f === 0 ? { oid: "c" } : null;
          }
          nodes.push({ databaseId: repo.id, defaultBranchRef: { target: files } });
          facts.push({ kind: "node", at: req.index, installationId: id, repoId, has: repo.config });
        }
      }
      return [200, errors.length > 0 ? { data: { nodes }, errors } : { data: { nodes } }];
    }
    return [404, { message: "Not Found" }];
  };

  const kindOf = (method: string, p: string): Kind => {
    if (method === "GET" && p === "/app/installations") return "appPage";
    if (method === "GET" && /^\/app\/installations\/\d+$/.test(p)) return "installation";
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(p)) return "mint";
    if (method === "GET" && /^\/(repos\/[^/]+\/[^/]+|repositories\/\d+)\/installation$/.test(p)) {
      return "owner";
    }
    if (method === "GET" && p === "/installation/repositories") return "listing";
    if (method === "GET" && /^\/(repos\/[^/]+\/[^/]+|repositories\/\d+)$/.test(p)) return "repo";
    if (method === "POST" && p === "/graphql") return "graphql";
    return "other";
  };

  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const auth = request.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const appId = jwtApp(token);
      const kind = kindOf(request.method, url.pathname);
      const named = /^\/app\/installations\/(\d+)/.exec(url.pathname);
      const req: Request = {
        index: state.ledger.requests++,
        kind,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        installationId:
          named !== null ? Number(named[1]) : appId === undefined ? tokens.get(token) : undefined,
        appId,
      };
      state.ledger.seen.push(req);
      if (process.env.MODEL_TRACE === "requests")
        process.stderr.write(`    ${req.index} ${req.kind} ${req.path}\n`);
      if (probe.dead) return yield* Effect.die(new Crash());
      const key = `${req.kind} ${url.pathname}`;
      let fault: Fault | undefined;
      if (lasting !== undefined && lasting.key === key && lasting.left > 0) {
        lasting.left--;
        fault = lasting.fault;
      } else {
        lasting = undefined;
        fault = state.plan.at?.(req);
        if (fault !== undefined && "status" in fault && (fault.times ?? 1) > 1) {
          lasting = { key, left: (fault.times ?? 1) - 1, fault };
        }
      }
      if (fault !== undefined && "crash" in fault) {
        probe.dead = true;
        return yield* Effect.die(new Crash());
      }
      const facts: Array<Fact> = [];
      const real = answer(req, url, body, facts);
      let status = real[0];
      let payload: unknown = real[1];
      let headers = real[2] ?? {};
      if (fault !== undefined && "status" in fault) {
        status = fault.status;
        payload = { message: `the plan's ${fault.status}` };
        headers = fault.headers ?? {};
        // What a 404 says, GitHub said: the facts of a 404.
        const said = facts.flatMap((f): Array<Fact> => {
          if (status !== 404) return [];
          if (f.kind === "installation")
            return [{ ...f, account: undefined, suspended: undefined }];
          if (f.kind === "repo")
            return [{ kind: "repo", at: f.at, installationId: f.installationId, asked: f.asked }];
          if (f.kind === "owner") return [{ ...f, installationId: undefined }];
          return [];
        });
        facts.length = 0;
        facts.push(...said);
      }
      state.ledger.facts.push(...facts);
      if (state.plan.after !== undefined) yield* state.plan.after(req);
      return HttpClientResponse.fromWeb(
        request,
        new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
          status,
          headers,
        }),
      );
    }),
  );
  return Layer.succeed(HttpClient.HttpClient, client);
};

/**
 * A clock at the model's time whose short sleeps (the transport's backoff) pass at once and whose
 * long ones (a request's timeout) never end: no test waits on the wall clock.
 */
export const modelClock = (now: () => number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => now(),
  currentTimeMillis: Effect.sync(now),
  currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
  monotonicTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
  sleep: (d: Duration.Duration) => (Duration.toMillis(d) <= 10_000 ? Effect.void : Effect.never),
});
