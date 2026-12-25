// The statistics on a large workspace: 200,000 exits, 500,000 step rows, 100,000 agent runs,
// 50,000 reviews, in 30 days. Run with `BENCH=1`; it prints each method's time.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { everything, History } from "../src/History.ts";
import { Projection } from "../src/Projection.ts";
import { event, exit, repo, summary } from "./fixtures.ts";
import { DAY, exec, Services, T0 } from "./support.ts";

const time = <A, E, R>(label: string, self: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = performance.now();
    const a = yield* self;
    process.stderr.write(`\n${label}: ${(performance.now() - start).toFixed(0)} ms`);
    return a;
  });

describe.runIf(process.env.BENCH === "1")("statistics at scale", () => {
  it.effect(
    "eachMethodReadsRowsPerGroupNotPerExit",
    () =>
      Effect.gen(function* () {
        const summary = (login: string) =>
          `json_object('title','t','url','u','author',json_object('login',${login},'avatar_url','a','bot',json('false')),'created_at','','head_ref','','additions',0,'deletions',0,'changed_files',0,'review_decision',NULL,'reviews',json('[]'),'requested',json('[]'),'checks',NULL)`;
        yield* exec(
          "INSERT INTO repos (installation_id, repo_id, name, has_config) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50) SELECT 1, i, 'o/r' || i, 1 FROM n",
        );
        yield* exec(
          `INSERT INTO exits (installation_id, repo_id, seq, trunk, pr, outcome, detail, summary,
             author_login, enqueued_at, duration_secs, steps, head, at)
           WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000)
           SELECT 1, 1 + i % 50, i, 'main', i,
             CASE WHEN i % 2 = 0 THEN 'merged' WHEN i % 5 = 1 THEN 'ejected' ELSE 'dequeued' END,
             '', ${summary("'dev' || (i % 200)")}, 'dev' || (i % 200),
             ? - (i * 12345) % ${30 * DAY} - (i * 7919) % 3600000,
             ((i * 7919) % 3600000) / 1000.0, NULL, NULL, ? - (i * 12345) % ${30 * DAY}
           FROM n`,
          T0,
          T0,
        );
        yield* exec(
          `INSERT INTO exit_steps (installation_id, repo_id, seq, step, secs, at, author_login)
           SELECT e.installation_id, e.repo_id, e.seq, s.value,
             (e.seq * 31 + length(s.value)) % 1000 / 3.0, e.at, e.author_login
           FROM exits e, json_each('["waiting","held","rebasing","checks","fixing"]') s
           WHERE e.outcome = 'merged'`,
        );
        // A job's spend is its metered run, never its event's word.
        yield* exec(
          `INSERT INTO runs (installation_id, repo_id, job_key, attempt, pr, at, task, model, effort,
             unit, amount, input, cache_read, cache_write, cache_write_long, output, refusals,
             responses, cut, shown_runs, shown_failed, shown_turns)
           WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
           SELECT 1, 1 + i % 50, 'job-' || i, 1, i, ? - (i * 777) % ${30 * DAY}, 'fix',
             'claude-opus-5-' || (i % 4), 'high', 'usd', 0.5, 1000, 0, 0, 0, 100, 0, 1, 0, 1, 0,
             i % 9 FROM n`,
          T0,
        );
        yield* exec(
          `INSERT INTO review_facts (installation_id, repo_id, review_id, number, status, answered,
             waited_secs, findings, answers, created_at, version)
           WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
           SELECT 1, 1 + i % 50, i, i % 7000,
             CASE i % 4 WHEN 0 THEN 'approved' WHEN 1 THEN 'changes' WHEN 2 THEN 'asks' ELSE 'stale' END,
             i % 3 = 0, CASE WHEN i % 2 = 0 THEN i % 900 END,
             '[{"id":"f1","kind":"other","confidence":80,"lean":"change","asked":true,"sentBack":false,"withdrawn":false,"outcome":"fixed"}]',
             '{}', ? - (i * 4321) % ${29 * DAY}, 1
           FROM n`,
          T0,
        );
        const [n] = yield* exec(
          "SELECT (SELECT count(*) FROM exits) AS e, (SELECT count(*) FROM exit_steps) AS s",
        );
        expect({ ...n }).toEqual({ e: 200_000, s: 500_000 });
        const h = yield* History;
        const now = T0 + 1;
        const stats = yield* time(
          "exitStats",
          Effect.map(h.exitStats(1, everything, 30, 0, now), (g) => g.rows),
        );
        expect(stats.length).toBe(51);
        const devs = yield* time(
          "developerStats",
          Effect.map(h.developerStats(1, everything, 30, now), (g) => g.rows),
        );
        expect(devs.length).toBe(200);
        const steps = yield* time("stepStats", h.stepStats(1, everything, 30, now));
        expect(steps.length).toBe(5);
        const days = yield* time("mergedByDay", h.mergedByDay(1, everything, 30, now));
        expect(days.reduce((a, b) => a + b, 0)).toBeGreaterThan(90_000);
        const spends = yield* time(
          "spendStats",
          Effect.map(h.spendStats(1, everything, 30, now), (g) => g.rows),
        );
        expect(spends.reduce((n, s) => n + s.runs, 0)).toBe(100_000);
        const reviews = yield* time("reviewStats", h.reviewStats(1, everything, 30, now));
        expect(reviews.prs).toBeGreaterThan(0);
        yield* time(
          "exits page",
          h.exits(
            {
              installationId: 1,
              slice: everything,
              outcomes: [],
              days: { _tag: "None" } as never,
              before: { _tag: "None" } as never,
              limit: 50,
              pr: { _tag: "None" } as never,
            },
            now,
          ),
        );
      }).pipe(Effect.provide(Services)),
    300_000,
  );

  it.effect(
    "bytesPerMergedPr",
    () =>
      Effect.gen(function* () {
        const p = yield* Projection;
        yield* repo(1, 1, "acme/widgets");
        const size = Effect.map(
          exec("SELECT page_count * page_size AS b FROM pragma_page_count, pragma_page_size"),
          (r) => r[0]?.b as number,
        );
        const before = yield* size;
        const N = 4_000;
        const person = (login: string) => ({
          login,
          avatarUrl: `https://avatars.githubusercontent.com/u/${login.length * 7919}?v=4`,
          bot: false,
        });
        const finding = (i: number) => ({
          id: `f${i}`,
          kind: "correctness",
          confidence: 85,
          lean: "change" as const,
          asked: i === 0,
          sentBack: i !== 0,
          withdrawn: false,
          outcome: "fixed" as const,
        });
        for (let start = 0; start < N; start += 500) {
          const rows = Array.from({ length: 500 }, (_, k) => {
            const i = start + k + 1;
            return [
              exit(1, 10 * i, i, "merged", {
                detail: "4f1c2a9e0b7d3c5e8a1f6b2d9c0e7a3b5d8f1c2a",
                summary: {
                  ...summary({
                    title: `Fix the flaky retry in the uploader when the network drops (#${i})`,
                  }),
                  url: `https://github.com/acme/widgets/pull/${i}`,
                  author: Option.some(person("ann-developer")),
                  createdAt: "2026-12-01T10:00:00Z",
                  headRef: `ann/fix-uploader-${i}`,
                  additions: 120,
                  deletions: 30,
                  changedFiles: 6,
                  reviewDecision: Option.some("APPROVED"),
                  reviews: [{ reviewer: person("bob-reviewer"), state: "APPROVED" }],
                  requested: [],
                  checks: Option.some("SUCCESS"),
                },
                enqueuedAt: T0 - 3_600_000,
                steps: { waiting: 1200.5, held: 0, rebasing: 30.25, checks: 2300.75, fixing: 0 },
                at: T0,
              }),
              event(1, 10 * i + 1, i, "fix", "3 turns, $0.42, by claude-opus-5-5 at high effort"),
              event(
                1,
                10 * i + 2,
                i,
                "reviewed",
                "1 turns, $0.18, by claude-opus-5-5 at high effort",
              ),
              {
                _tag: "Review" as const,
                installationId: 1,
                repoId: 1,
                reviewId: 2 * i,
                number: i,
                status: "approved" as const,
                answered: false,
                waitedSecs: Option.none(),
                findings: [finding(0), finding(1), finding(2)],
                answers: {},
                createdAt: T0,
                version: 3,
              },
              ...(i % 2 === 0
                ? [
                    {
                      _tag: "Review" as const,
                      installationId: 1,
                      repoId: 1,
                      reviewId: 2 * i + 1,
                      number: i,
                      status: "changes" as const,
                      answered: false,
                      waitedSecs: Option.none(),
                      findings: [finding(1)],
                      answers: {},
                      createdAt: T0,
                      version: 2,
                    },
                  ]
                : []),
            ];
          }).flat();
          yield* p.apply(rows);
        }
        yield* exec("VACUUM");
        const per = ((yield* size) - before) / N;
        process.stderr.write(`\nbytes per merged PR: ${per.toFixed(0)}`);
        expect(per).toBeGreaterThan(0);
      }).pipe(Effect.provide(Services)),
    300_000,
  );
});
