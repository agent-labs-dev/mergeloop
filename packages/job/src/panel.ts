// A panel of fresh agents on each finding only the reviewer's word shows: `job.rs`'s
// `verify_findings`, `cast` and `abstain`. What the reviewer wrote of votes counts for nothing:
// every finding's `verified` is the panel's, or none.
//
// Each panel seats `PANEL_FINDING.seats` agents, each in a worktree of the head of its own
// (`bench.ts`), reading only, with the claim as `claim` writes it and nothing of how the reviewer
// got there. Panels sit together, up to `SEATS_AT_ONCE` agents at a time, and all of them within one
// agent's timeout from the first: each agent is given what is left of it, so one still at work when
// it ends times out and abstains, as one that ran out of its own time does. However many findings,
// the panels end within one agent's timeout, and the review posts within the job's time.
//
// A vote is the agent's answer's last line (`vote`). A run that broke, gave up, or did not start
// abstains, with why.
import { Review, type ReviewSettings, Spend } from "@mergeloop/core";
import type { ResolverSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import type { Resolution } from "./agent/claude.ts";
import type { Agent } from "./agent/resolver.ts";
import * as Bench from "./bench.ts";
import { bounded } from "./markers.ts";
import { verifyPrompt } from "./question.ts";
import { claim, vote } from "./verdicts.ts";

/**
 * How many verifying agents run at once, across every panel of a review. Panels one after another
 * let a review with several findings outlast the job's timeout, since each agent may take its whole
 * timeout; all at once would start an agent and a worktree per seat for up to 25 findings. Three
 * panels of `PANEL_FINDING` sit together.
 */
export const SEATS_AT_ONCE = 9;

export interface Panels {
  readonly bench: Bench.Bench;
  /** Where the PR left the trunk: its changes are `base..HEAD`. */
  readonly base: string;
  readonly prTitle: string;
  readonly depth: ReviewSettings.Depth;
  readonly agent: Pick<Agent, "verify">;
  /** The spec's agent, as each run's spend names it, and whose timeout every panel ends within. */
  readonly resolver: ResolverSpec;
  readonly transcripts: string;
  readonly event: (kind: string, message: string) => void;
}

/** An abstention, its reason bounded and made keepable as a vote's is: a run's error is any size. */
const abstain = (why: string): Review.Vote => ({ verdict: "abstained", why: bounded(why) });

/** A verifier's vote, from how its run ended: one that broke or gave up abstains. */
export const cast = (run: Resolution): Review.Vote =>
  run.outcome._tag === "Resolved" ? vote(run.text) : abstain(run.outcome.why);

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `findings`, each that wants votes verified by a panel of its own, the rest verified by none. */
export const verifyFindings = async (
  p: Panels,
  findings: ReadonlyArray<Review.Finding>,
): Promise<Array<Review.Finding>> => {
  const panel = Review.PANEL_FINDING;
  const deadline = performance.now() + p.resolver.timeout_secs * 1_000;
  const out: Array<Review.Finding> = findings.map((f) => ({ ...f, verified: Option.none() }));
  const wanted = out.flatMap((f, i) => (Review.wantsVotes(f, p.depth) ? [{ i, f }] : []));
  const perBatch = Math.max(Math.floor(SEATS_AT_ONCE / panel.seats), 1);
  for (let from = 0; from < wanted.length; from += perBatch) {
    const batch = wanted.slice(from, from + perBatch);
    const ran = await Promise.allSettled(
      batch.map(({ i, f }) =>
        Bench.seat(p.bench, `verify${i}`, panel.seats, async (seat, workdir) => {
          // However the agent fails to run, thrown at once among them, the seat abstains.
          try {
            const run = await p.agent.verify(
              workdir,
              verifyPrompt({ base: p.base, prTitle: p.prTitle, claim: claim(f) }),
              `${p.transcripts}/verify-${f.id}-${seat}-${p.bench.head.slice(0, 12)}.jsonl`,
              Math.max(deadline - performance.now(), 0),
            );
            return { ok: true as const, run };
          } catch (e) {
            return { ok: false as const, why: `the agent failed: ${message(e)}` };
          }
        }),
      ),
    );
    for (const [k, { i, f }] of batch.entries()) {
      const runs = ran[k] as PromiseSettledResult<
        Array<{ ok: true; run: Resolution } | { ok: false; why: string }>
      >;
      if (runs.status === "rejected") throw runs.reason;
      const votes = runs.value.map((r) => {
        if (!r.ok) return abstain(r.why);
        const v = cast(r.run);
        const spend: Spend.Spend = {
          task: "review",
          done: v.verdict !== "abstained",
          files: "",
          turns: r.run.turns,
          costUsd: r.run.costUsd,
          model: Option.some(p.resolver.model),
          effort: Option.some(p.resolver.effort),
        };
        p.event(Spend.kind(spend), Spend.message(spend));
        return v;
      });
      const verified = Review.verdict(panel, votes);
      p.event("verified", `${f.id}: ${Review.holds(verified)} of ${panel.seats} hold`);
      out[i] = { ...f, verified: Option.some(verified) };
    }
  }
  return out;
};
