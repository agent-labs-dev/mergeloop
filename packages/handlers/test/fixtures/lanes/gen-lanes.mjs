// Writes the lane views' cases, saved lanes as the Rust saves them, with the events and reviews a
// view reads. Run: node gen-lanes.mjs > cases.jsonl, then `rust-lanes.rs` over it for
// rust-lanes.jsonl (each line a case's views).
let seed = 20261211;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const int = (n) => Math.floor(rand() * n);
const pick = (xs) => xs[int(xs.length)];
const maybe = (p, f) => (rand() < p ? f() : null);

const person = () => {
  const login = pick(["ana", "bo", "dependabot[bot]", "cy"]);
  return {
    login,
    avatar_url: `https://avatars.example/${login}`,
    ...(rand() < 0.2 ? { bot: true } : {}),
  };
};
const CHECKS = [null, "SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"];
const DECISIONS = [null, "APPROVED", "REVIEW_REQUIRED", "CHANGES_REQUESTED", "SOMETHING_NEW"];
const layerSummary = (number) => ({
  number,
  title: `layer ${number}`,
  url: `https://github.example/o/r/pull/${number}`,
  head_ref: `l${number}`,
  author: maybe(0.8, person),
  additions: int(500),
  deletions: int(300),
  ...(rand() < 0.8 ? { checks: pick(CHECKS) } : {}),
});
const summary = (layers) => ({
  title: pick(["Fix it", "Add the thing", "", "Ünïcode — title"]),
  url: "https://github.example/o/r/pull/1",
  author: maybe(0.85, person),
  created_at: "2026-12-01T10:00:00Z",
  head_ref: pick(["topic", "feat/x", "patch-1"]),
  ...(rand() < 0.7 ? { fork: rand() < 0.3 } : {}),
  additions: int(4000),
  deletions: int(4000),
  changed_files: int(80),
  review_decision: pick(DECISIONS),
  reviews: Array.from({ length: int(3) }, () => ({
    reviewer: person(),
    state: pick(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]),
  })),
  requested: Array.from({ length: int(3) }, person),
  checks: pick(CHECKS),
  ...(rand() < 0.7 ? { fixes: int(4), fix_budget: int(5) } : {}),
  ...(layers.length > 0 && rand() < 0.7 ? { stack: layers.map(layerSummary) } : {}),
});
const REVIEW_HOLDS = ["reviewing", "review_asks", "review_failed", "review_changes"];
const leafHold = () => {
  switch (int(17)) {
    case 0:
      return { kind: "draft" };
    case 1:
      return { kind: "review_required" };
    case 2:
      return { kind: "changes_requested" };
    case 3:
      return { kind: "workflow_approval" };
    case 4:
      return { kind: "fork_edits_off", trunk: "main" };
    case 5:
      return { kind: "no_queue", base: "dev", queues: pick([[], ["main"], ["main", "release"]]) };
    case 6:
      return { kind: "no_subscription" };
    case 7:
      return { kind: "fair_use_limit" };
    case 8:
      return { kind: "prep_rebasing" };
    case 9:
      return rand() < 0.5
        ? { kind: "prep_checks" }
        : { kind: "prep_checks", waiting: pick([["ci"], ["ci", "lint"], []]) };
    case 10:
      return { kind: "prep_fixing" };
    case 11:
      return { kind: "agent_unavailable", reason: "no key for the agent" };
    case 12:
      return { kind: "unresolved_threads", count: int(5) };
    default:
      return { kind: pick(REVIEW_HOLDS) };
  }
};
const state = (layers) => {
  const r = rand();
  if (r < 0.3) return "Waiting";
  if (r < 0.55) return "Active";
  const leaf = leafHold();
  return {
    Held:
      layers.length > 0 && rand() < 0.5
        ? { kind: "layer", number: pick(layers), hold: leaf }
        : leaf,
  };
};
const KINDS = [
  "enqueued",
  "held",
  "rebasing",
  "published",
  "rebase-skipped",
  "rerunning",
  "batch",
  "fixing",
  "comment",
  "job",
  "merged",
];

const cases = [];
for (let c = 0; c < 100; c++) {
  const lanes = [];
  const steps = {};
  const reviews = [];
  const repos = ["o/r", "o/s"].slice(0, 1 + int(2));
  for (const repo of repos) {
    for (const trunk of ["main", "release"].slice(0, 1 + int(2))) {
      const entries = [];
      const n = int(7);
      for (let i = 0; i < n; i++) {
        const number = 100 + c * 50 + lanes.length * 10 + i * 3;
        const layers =
          rand() < 0.25 ? [number + 1, number + 2].slice(0, 1 + int(2)).concat([number + 3]) : [];
        const entry = { number, priority: rand() < 0.25, state: state(layers) };
        if (rand() < 0.9) entry.summary = summary(layers);
        if (layers.length > 0) entry.layers = layers;
        entries.push(entry);
        for (const pr of layers.length > 0 ? layers : [number]) {
          if (rand() < 0.5)
            steps[`${repo}#${pr}`] = Array.from({ length: int(4) }, () => pick(KINDS));
          if (rand() < 0.5) {
            const findings = Array.from({ length: int(5) }, () => {
              const asked = rand() < 0.3;
              return { asked, sent_back: !asked && rand() < 0.4 };
            });
            reviews.push({
              repo,
              pr,
              status: pick([
                "pending",
                "running",
                "asks",
                "failed",
                "approved",
                "changes",
                "stale",
              ]),
              findings,
              asked: findings.some((f) => f.asked) ? ["ana"] : [],
              answered_by: maybe(0.3, () => "bo"),
            });
          }
        }
      }
      const lane = { entries };
      const active = entries.filter((e) => e.state === "Active");
      if (active.length > 0 && rand() < 0.4) {
        const m = pick(active);
        lane.merging = {
          number: m.number,
          prs: m.layers ?? [m.number],
          top: (m.layers ?? [m.number]).at(-1),
          head: "abc",
        };
      }
      if (rand() < 0.2) lane.batch_pr = 9000 + c;
      lanes.push({ repo, trunk, lane });
    }
  }
  cases.push({ lanes, steps, reviews });
}
for (const c of cases) process.stdout.write(`${JSON.stringify(c)}\n`);
