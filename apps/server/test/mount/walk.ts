// The walk over the event table: every case of `@mergeloop/webhooks`' table fixtures, and a
// delivery of every row of `TABLE` with every action it names, under two repositories of two
// installations, each signed and posted to the mounted route. What each must leave is what the
// table's `plan` says of it, read independently of the mount: the change marks counted in order,
// the facts, the asks, the status. Then, for one delivery of each event, the object evicted at
// each statement of its apply, and the delivery sent again: it must end as if applied once.
import { type Change, Heard, type KeptFact } from "@mergeloop/store";
import { plan, readPayload, TABLE } from "@mergeloop/webhooks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import tableCases from "../../../../packages/webhooks/test/fixtures/table-cases.json" with {
  type: "json",
};
import type { DoorView } from "../../src/Delivery.ts";
import { T0, type World } from "./harness.ts";

export interface Case {
  readonly name: string;
  readonly event: string | undefined;
  readonly body: Uint8Array;
}

const bytes = (s: string) => new TextEncoder().encode(s);

/** The cases the webhooks' table is held to the Rust by. */
const fixtureCases: ReadonlyArray<Case> = (
  tableCases as ReadonlyArray<{
    name: string;
    event: string | null;
    body?: string;
    bodyHex?: string;
  }>
).map((c) => ({
  name: `fixture: ${c.name}`,
  event: c.event ?? undefined,
  body:
    c.bodyHex === undefined
      ? bytes(c.body ?? "")
      : Uint8Array.from(c.bodyHex.match(/../g) ?? [], (h) => Number.parseInt(h, 16)),
}));

/** Every action a row of the table names, and one it does not. */
export const ACTIONS = [
  "opened",
  "synchronize",
  "labeled",
  "edited",
  "privatized",
  "publicized",
  "created",
  "renamed",
  "transferred",
  "deleted",
  "suspend",
  "unsuspend",
  "new_permissions_accepted",
  "added",
  "removed",
  "completed",
  "other",
];

/** The two repositories, of two installations. */
export const TARGETS = [
  { installation: 7, repoId: 42, name: "o/r" },
  { installation: 8, repoId: 43, name: "p/s" },
] as const;

/** A delivery naming everything any row reads. */
export const body = (
  action: string,
  target: (typeof TARGETS)[number],
  ref = "refs/heads/main",
  headRepo = "fork/r",
) =>
  bytes(
    JSON.stringify({
      action,
      ref,
      sha: "5a",
      installation: { id: target.installation },
      repository: { id: target.repoId, full_name: target.name, default_branch: "main" },
      pull_request: {
        number: 5,
        state: "open",
        head: { sha: "4e", repo: { full_name: headRepo } },
      },
      label: { name: "queue" },
      check_run: { head_sha: "c1" },
      check_suite: { head_sha: "c2", pull_requests: [{ number: 5 }, { number: 6 }] },
      workflow_run: { head_sha: "w1" },
    }),
  );

/** Every row with every action, for each repository; a push to another branch; an event no row has. */
const rowCases: ReadonlyArray<Case> = [...Object.keys(TABLE), "star", undefined].flatMap((event) =>
  TARGETS.flatMap((target) =>
    ACTIONS.flatMap((action) => [
      { name: `${event} ${action} ${target.name}`, event, body: body(action, target) },
      ...(event === "push" || event === "pull_request"
        ? [
            {
              name: `${event} ${action} ${target.name}, another branch, not a fork`,
              event,
              body: body(action, target, "refs/heads/feature", target.name),
            },
          ]
        : []),
    ]),
  ),
);

export const CASES: ReadonlyArray<Case> = [...fixtureCases, ...rowCases];

/** What a delivery must leave, from the table's own `plan`. */
export interface Expected {
  readonly status: number;
  /** The object, and its view, or none. */
  readonly door: Option.Option<{ readonly name: string; readonly view: DoorView }>;
  readonly asks: ReadonlyArray<readonly [number, number]>;
}

/** The marks `changes` leave on a fresh object, counted in order. */
const marksOf = (changes: ReadonlyArray<Change>): DoorView["marks"] => {
  let repo = 0;
  const prs = new Map<number, number>();
  const values = new Map<string, number>();
  const prefixes = new Set<string>();
  for (const c of changes) {
    switch (c.kind) {
      case "repo":
        repo++;
        break;
      case "pr":
        prs.set(c.number, (prs.get(c.number) ?? 0) + 1);
        break;
      case "value":
        values.set(c.key, (values.get(c.key) ?? 0) + 1);
        break;
      case "values_under":
        for (const [k, n] of values) if (k.startsWith(c.prefix)) values.set(k, n + 1);
        prefixes.add(c.prefix);
        break;
    }
  }
  return {
    repo,
    prs: [...prs].sort(([a], [b]) => a - b),
    values: [...values].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    prefixes: [...prefixes].sort(),
  };
};

export const expected = (c: Case, delivery: string): Expected => {
  const payload = readPayload(c.body);
  if (payload === undefined) return { status: 400, door: Option.none(), asks: [] };
  const p = plan(c.event, payload);
  const asks = [
    ...new Map(
      p.rereads.map((r) => {
        const key = [r.installationId, r.kind === "installation" ? 0 : r.repoId] as const;
        return [key.join("/"), key] as const;
      }),
    ).values(),
  ].sort(([a, b], [c2, d]) => a - c2 || b - d);
  const door = Option.map(p.door, (d) => {
    // The facts as the table states them, written out here rather than by the object's code;
    // a fresh object's generations count from 1 in the order heard.
    const facts: ReadonlyArray<KeptFact> = [
      ...Option.toArray(
        Option.map(d.pushed, (p) => ({ kind: "pushed" as const, pr: p.number, head: p.head })),
      ),
      ...Option.toArray(
        Option.map(d.labeled, (l) => ({ kind: "labeled" as const, pr: l.number, label: l.label })),
      ),
    ].map((fact, i) => ({ fact, gen: i + 1, delivery, heardAt: T0 }));
    const forkHeads = Option.toArray(
      Option.map(d.forkLabeled, (f) => [f.number, f.label, f.head] as const),
    );
    return {
      // The repository id, and nothing else, written out rather than by `objectName`.
      name: `repo:${d.target.repoId}`,
      view: {
        repoId: String(d.target.repoId),
        installation: String(d.target.installationId),
        wokeAt: T0,
        // No queue holds a fresh object: nothing to wake, no alarm.
        alarmAt: null,
        marks: marksOf(d.changes),
        facts,
        forkHeads,
      } satisfies DoorView,
    };
  });
  return { status: 204, door, asks };
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What `world` holds after one delivery, against what `want` says. */
const check = async (world: World, c: Case, want: Expected, status: number) => {
  const breaches: Array<string> = [];
  const say = (what: string, got: unknown, wanted: unknown) =>
    breaches.push(`${c.name}: ${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(wanted)}`);
  if (status !== want.status) say("status", status, want.status);
  const names = [...world.objects.keys()];
  const wantNames = Option.match(want.door, { onNone: () => [], onSome: (d) => [d.name] });
  if (!same(names, wantNames)) say("objects", names, wantNames);
  if (Option.isSome(want.door)) {
    const view = await world.doorOf(want.door.value.name);
    if (!same(view, want.door.value.view)) say("object", view, want.door.value.view);
  }
  const asks = await world.asks();
  if (!same(asks, want.asks)) say("asks", asks, want.asks);
  const after = world.seen.background.length;
  const wantAfter = want.asks.length > 0 ? 1 : 0;
  if (after !== wantAfter) say("work after the response", after, wantAfter);
  // Started after the asks were kept, never before: D1 held them when it started.
  for (const b of world.seen.background) {
    if (b.asksAtStart !== want.asks.length)
      say("asks when work after it started", b.asksAtStart, want.asks.length);
  }
  return breaches;
};

/** Every case, once each on an emptied world. */
export const walk = async (world: World, cases: ReadonlyArray<Case> = CASES) => {
  const breaches: Array<string> = [];
  let i = 0;
  for (const c of cases) {
    i++;
    await world.reset();
    const delivery = `case-${i}`;
    const response = await world.post(c.event, c.body, { delivery });
    breaches.push(...(await check(world, c, expected(c, delivery), response.status)));
  }
  return breaches;
};

/** One case of each event that reaches an object with something to mark or keep. */
export const evictionCases = (cases: ReadonlyArray<Case> = CASES) => {
  const byEvent = new Map<string, Case>();
  for (const c of cases) {
    const want = expected(c, "x");
    if (Option.isNone(want.door)) continue;
    const v = want.door.value.view;
    const rich = v.marks.repo + v.marks.prs.length + v.marks.values.length + v.facts.length;
    const key = String(c.event);
    const kept = byEvent.get(key);
    if (kept === undefined || rich > richness(kept)) byEvent.set(key, c);
  }
  return [...byEvent.values()];
};

const richness = (c: Case) =>
  Option.match(expected(c, "x").door, {
    onNone: () => 0,
    onSome: ({ view: v }) =>
      v.marks.repo + v.marks.prs.length + v.marks.values.length + v.facts.length,
  });

/**
 * Each case's delivery, its object evicted at each statement of its apply in turn: GitHub must
 * be told 5xx, and the same delivery sent again must leave what one delivery leaves.
 */
export const evictionWalk = async (world: World, cases: ReadonlyArray<Case>) => {
  const breaches: Array<string> = [];
  let i = 0;
  for (const c of cases) {
    i++;
    const delivery = `evicted-${i}`;
    const want = expected(c, delivery);
    await world.reset();
    await world.post(c.event, c.body, { delivery });
    const statements = world.seen.objectStatements;
    if (statements === 0) breaches.push(`${c.name}: the object ran no statement`);
    for (let at = 1; at <= statements; at++) {
      await world.reset();
      world.seen.crashAt = at;
      const first = await world.post(c.event, c.body, { delivery });
      world.seen.crashAt = Number.POSITIVE_INFINITY;
      if (first.status < 500) {
        breaches.push(`${c.name}: evicted at statement ${at}, GitHub was told ${first.status}`);
      }
      world.seen.background = [];
      const again = await world.post(c.event, c.body, { delivery });
      const found = await check(
        world,
        { ...c, name: `${c.name}, evicted at ${at}` },
        want,
        again.status,
      );
      breaches.push(...found);
    }
  }
  return breaches;
};

/** A delivery of PR `pr`'s event `action`, as GitHub sends it, to repository 42. */
const prDelivery = (action: string, pr: number, head = "4e", headRepo = "o/r") =>
  bytes(
    JSON.stringify({
      action,
      installation: { id: 7 },
      repository: { id: 42, full_name: "o/r", default_branch: "main" },
      pull_request: {
        number: pr,
        state: "open",
        head: { sha: head, repo: { full_name: headRepo } },
      },
      label: { name: "queue" },
    }),
  );

/**
 * What the queue takes of the facts, across deliveries: a fact heard again after the queue read
 * it survives the queue's clear (a label put on again, a head that went A, B, A), and a fork PR's
 * head when labeled survives a thousand and one pushes and labels of other PRs.
 */
export const factsWalk = async (world: World) => {
  const breaches: Array<string> = [];
  const obj = () => world.objects.get("repo:42");
  const take = () => {
    const o = obj();
    if (o === undefined) throw new Error("no object");
    return world.run(
      Effect.flatMap(Heard, (h) => h.facts).pipe(Effect.provide(o.context), Effect.orDie),
    );
  };
  const clear = (taken: ReadonlyArray<KeptFact>) => {
    const o = obj();
    if (o === undefined) throw new Error("no object");
    return world.run(
      Effect.flatMap(Heard, (h) => h.clear(taken)).pipe(Effect.provide(o.context), Effect.orDie),
    );
  };

  await world.reset();
  await world.post("pull_request", prDelivery("labeled", 5), { delivery: "l-1" });
  let taken = await take();
  await world.post("pull_request", prDelivery("labeled", 5), { delivery: "l-2" });
  await clear(taken);
  if (!(await take()).some((f) => f.fact.kind === "labeled" && f.fact.pr === 5)) {
    breaches.push("a label put on again after the read was cleared");
  }

  await world.reset();
  await world.post("pull_request", prDelivery("synchronize", 6, "A"), { delivery: "s-1" });
  taken = await take();
  await world.post("pull_request", prDelivery("synchronize", 6, "B"), { delivery: "s-2" });
  await world.post("pull_request", prDelivery("synchronize", 6, "A"), { delivery: "s-3" });
  await clear(taken);
  if (!(await take()).some((f) => f.fact.kind === "pushed" && f.fact.pr === 6)) {
    breaches.push("a head that went A, B, A after the read was cleared");
  }

  await world.reset();
  await world.post("pull_request", prDelivery("labeled", 7, "f0", "fork/r"), { delivery: "f" });
  for (let i = 1; i <= 1001; i++) {
    await world.post("pull_request", prDelivery("synchronize", 100 + i, "h"), {
      delivery: `p-${i}`,
    });
    await world.post("pull_request", prDelivery("labeled", 100 + i), { delivery: `q-${i}` });
  }
  const heads = (await world.doorOf("repo:42"))?.forkHeads ?? [];
  if (!heads.some(([pr, , head]) => pr === 7 && head === "f0")) {
    breaches.push("a fork PR's head when labeled was dropped for facts the queue can read back");
  }
  return breaches;
};
