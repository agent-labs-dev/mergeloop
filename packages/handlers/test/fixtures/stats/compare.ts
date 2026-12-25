// The comparison of the statistics routes with the Rust's answers (`expected.jsonl`): each
// history seeded through `Projection.apply` into a world whose user reads its `readable`, each
// query asked of both routes over HTTP, each body compared with the Rust's byte for byte, but
// for serde's `1.0` where JavaScript writes `1`. What differs is classified, path by path.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Lane, ReviewStatus, Steps } from "@mergeloop/core";
import type { ProjectionRow } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { eventRow, exitRow, known, project, reviewRow, summaryOf } from "../../seed.ts";
import { app, type Call, github, req, type Scripted, session } from "../../support.ts";
import type { Ports } from "../../walk.ts";
import { type History, histories, NOW } from "./histories.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

/** One answer of the Rust's. */
export interface Expected {
  readonly history: string;
  readonly query: number;
  readonly route: "stats" | "review";
  readonly rust: string;
}

export const expected = (): ReadonlyArray<Expected> =>
  readFileSync(`${HERE}expected.jsonl`, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Expected);

/**
 * serde's JSON as JavaScript writes the same values: an integral float's `.0` dropped. Every
 * other number is the same shortest round trip in both, so its text is kept.
 */
export const asJs = (json: string): string => {
  let out = "";
  for (let i = 0; i < json.length; ) {
    const c = json[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (json[j] !== '"') j += json[j] === "\\" ? 2 : 1;
      out += json.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i + 1;
      while (j < json.length && /[0-9.eE+-]/.test(json[j] as string)) j++;
      const token = json.slice(i, j);
      out += /^-?\d+\.0$/.test(token) ? token.slice(0, -2) : token;
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
};

/** The paths where two JSON values differ, with both sides. */
export const differences = (
  ts: unknown,
  rust: unknown,
  path = "",
): Array<{ readonly path: string; readonly ts: unknown; readonly rust: unknown }> => {
  if (typeof ts === "object" && ts !== null && typeof rust === "object" && rust !== null) {
    const keys = [...new Set([...Object.keys(ts), ...Object.keys(rust)])];
    return keys.flatMap((k) =>
      differences(
        (ts as Record<string, unknown>)[k],
        (rust as Record<string, unknown>)[k],
        `${path}/${k}`,
      ),
    );
  }
  return Object.is(ts, rust) ? [] : [{ path, ts, rust }];
};

/** How far apart two doubles are, in units in the last place of the larger. */
export const ulps = (a: number, b: number): number => {
  if (a === b) return 0;
  const m = Math.max(Math.abs(a), Math.abs(b));
  const ulp = 2 ** (Math.floor(Math.log2(m)) - 52);
  return Math.abs(a - b) / ulp;
};

const person = (
  p: { login: string; avatar_url: string; bot: boolean } | null,
): Lane.Person | null =>
  p === null ? null : { login: p.login, avatarUrl: p.avatar_url, bot: p.bot };

/** A history's rows as the repository objects project them, in the order they were written. */
export const rowsOf = (h: History): ReadonlyArray<ProjectionRow> => {
  const idOf = new Map(h.repos.map((r) => [`${r.installation} ${r.name}`, r.id]));
  const keyOf = (installation: number, repo: string) => {
    const repoId = idOf.get(`${installation} ${repo}`);
    if (repoId === undefined) throw new Error(`no repo ${repo}`);
    return { installationId: installation, repoId };
  };
  const seq = new Map<string, number>();
  const next = (kind: string, installation: number, repo: string) => {
    const k = `${kind} ${installation} ${repo}`;
    const n = (seq.get(k) ?? 0) + 1;
    seq.set(k, n);
    return n;
  };
  return [
    ...h.exits.map((e) =>
      exitRow(keyOf(e.installation, e.repo), next("exit", e.installation, e.repo), {
        pr: e.pr,
        outcome: e.outcome,
        at: e.at,
        summary: summaryOf(`#${e.pr}`, person(e.author)),
        ...(e.enqueued_at === null ? {} : { enqueuedAt: e.enqueued_at }),
        ...(e.steps === null ? {} : { steps: e.steps as Steps.StepTimes }),
      }),
    ),
    ...h.events.map((e) =>
      eventRow(
        keyOf(e.installation, e.repo),
        next("event", e.installation, e.repo),
        e.pr,
        e.kind,
        e.message,
        e.at,
      ),
    ),
    ...h.reviews.map((r) =>
      reviewRow(
        keyOf(r.installation, r.repo),
        r.id,
        r.number,
        r.status as ReviewStatus.ReviewStatus,
        r.created_at,
        {
          answered: r.answered,
          waitedSecs: Option.fromNullishOr(r.waited_secs),
          findings: r.findings,
        },
      ),
    ),
  ];
};

/** The query's URL of `route`. */
export const urlOf = (route: Expected["route"], q: History["queries"][number]) => {
  const params = new URLSearchParams({ days: String(q.days) });
  if (q.repo !== undefined) params.set("repo", q.repo);
  if (q.author !== undefined) params.set("author", q.author);
  return `/api/w/1/history/${route === "stats" ? "stats" : "review"}?${params}`;
};

/** One answer of ours beside the Rust's. */
export interface Compared extends Expected {
  readonly status: number;
  readonly ts: string;
}

/** Every history's every query, asked of both routes, over `ports`. */
export const compare = (ports: Ports = {}) =>
  Effect.gen(function* () {
    const byKey = new Map(expected().map((e) => [`${e.history} ${e.query} ${e.route}`, e]));
    const out: Array<Compared> = [];
    for (const h of histories()) {
      if (h.now !== NOW) throw new Error("a history read at another time than the tests' T0");
      const listing = (call: Call): Scripted =>
        call.path.startsWith("/user/installations/1/repositories")
          ? [
              200,
              "",
              JSON.stringify({
                total_count: h.readable.length,
                repositories: h.readable.map((full_name) => ({
                  id: h.repos.find(
                    (r) => r.installation === 1 && r.name.toLowerCase() === full_name.toLowerCase(),
                  )?.id,
                  full_name,
                })),
              }),
            ]
          : github(call);
      const a = app({ github: listing, ports });
      const answers = yield* a.run(
        Effect.gen(function* () {
          yield* session("tok");
          for (const r of h.repos) yield* known(r.installation, r.id, r.name);
          const rows = rowsOf(h);
          if (rows.length > 0) yield* project(rows);
          const got: Array<Compared> = [];
          for (const [i, q] of h.queries.entries()) {
            for (const route of ["stats", "review"] as const) {
              const e = byKey.get(`${h.name} ${i} ${route}`);
              if (e === undefined) throw new Error(`no Rust answer for ${h.name} ${i} ${route}`);
              const res = yield* a.fetch(
                req("GET", urlOf(route, q), { headers: { cookie: "mp_session=tok" } }),
              );
              got.push({ ...e, status: res.status, ts: res.text });
            }
          }
          return got;
        }),
      );
      out.push(...answers);
    }
    return out;
  });

/** What differs between ours and the Rust's, past the integral floats' `.0`. */
export const verdicts = (compared: ReadonlyArray<Compared>) =>
  compared.flatMap((c) => {
    if (c.status !== 200) {
      return [{ at: `${c.history} ${c.query} ${c.route}`, path: "", ts: c.status, rust: 200 }];
    }
    if (c.ts === asJs(c.rust)) return [];
    const at = `${c.history} ${c.query} ${c.route}`;
    const found = differences(JSON.parse(c.ts), JSON.parse(c.rust));
    // The same values, written otherwise: a difference too.
    return found.length > 0
      ? found.map((d) => ({ at, ...d }))
      : [{ at, path: "(bytes)", ts: c.ts, rust: c.rust }];
  });
