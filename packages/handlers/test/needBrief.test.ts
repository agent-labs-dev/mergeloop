// What the agent does about a need, in words: the Rust's unit tests of `crates/web/src/need.rs`
// that read a brief, by name, and each brief compared with the Rust's own, read from its source.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import type { V1 } from "@mergeloop/api";
import type { NeedViews } from "@mergeloop/api/routes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  args,
  brief,
  needView,
  type Reader,
  TEMPLATES,
  threads,
  waiting,
} from "../src/needBrief.ts";
import { decide, type Need, type NeedExit } from "../src/needDecide.ts";

const RUST = readFileSync(
  join(__dirname, "..", "..", "..", "crates", "web", "src", "need.rs"),
  "utf8",
);

/** A Rust string literal's text: `\"`, `\\` and `\n` read as Rust reads them. */
const rustText = (literal: string): string =>
  literal.replace(/\\(["\\n])/g, (_, c: string) => (c === "n" ? "\n" : c));

/** The Rust's `const NAME: &str = "…";`. */
const rustConst = (name: string): string => {
  const m = new RegExp(`const ${name}: &str = "((?:[^"\\\\]|\\\\.)*)";`, "s").exec(RUST);
  if (m === null) throw new Error(`no const ${name} in need.rs`);
  return rustText(m[1] ?? "");
};

/** The Rust's `brief` arm for `kind`, rendered with `vars`, `{{` and `}}` read as `format!` does. */
const rustBrief = (arm: string, vars: Record<string, string>): string => {
  const at = RUST.indexOf(`NeedKind::${arm} => format!(`);
  if (at < 0) throw new Error(`no arm ${arm} in need.rs`);
  const m = /format!\(\s*"((?:[^"\\]|\\.)*)"/s.exec(RUST.slice(at));
  if (m === null) throw new Error(`no format! for ${arm}`);
  return rustText(m[1] ?? "")
    .replace(/\{(\w+)\}/g, (_, v: string) => vars[v] ?? `{${v}}`)
    .replaceAll("{{", "{")
    .replaceAll("}}", "}");
};

const status = (queue: V1.QueueView | null): V1.PullStateView => ({
  repo: "o/r",
  number: 6,
  url: "",
  mergeloop: {
    state: "on",
    installed: true,
    has_config: true,
    override: null,
    config_error: null,
    hold: null,
    missing_key: null,
  },
  queue,
  merged: null,
  ejected: null,
});

const held = (reason: V1.HoldReasonView, layer: number | null = null): V1.QueueView => ({
  trunk: "main",
  state: "held",
  stage: null,
  hold: { reason, layer, message: "the hold" },
  priority: false,
  position: 2,
  stack: null,
  batch_pr: null,
});

const exit = (id: number, outcome: string, detail = "checks failed"): NeedExit => ({
  id,
  outcome,
  detail,
  head: Option.none(),
  at: "2026-11-04T10:00:00.000Z",
});

/** The Rust tests' `view`, told to `reader`. */
const view = (
  s: V1.PullStateView,
  e: NeedExit | null = null,
  reader: Reader = "agent",
): Effect.Effect<NeedViews.NeedView> =>
  Effect.map(
    decide(s, Option.fromNullishOr(e), [], Option.none(), Option.none(), Option.none()),
    (d) => needView(s, d, reader),
  );

const REASONS: ReadonlyArray<V1.HoldReasonView> = [
  "draft",
  "review_required",
  "changes_requested",
  "workflow_approval",
  "fork_edits_off",
  "no_queue",
  "no_subscription",
  "fair_use_limit",
  "prep_rebasing",
  "prep_checks",
  "prep_fixing",
  "agent_unavailable",
  "reviewing",
  "review_asks",
  "review_failed",
  "review_changes",
  "unresolved_threads",
  "other_queue",
];

/** The first `{name}` left in `text`, a placeholder no one filled. */
const unfilled = (text: string): string | undefined => /\{[A-Za-z]+\}/.exec(text)?.[0];

describe("crates/web/src/need.rs", () => {
  it.effect("an_agent_that_cannot_run_is_told_in_the_brief", () =>
    Effect.gen(function* () {
      const q = held("agent_unavailable");
      const v = yield* view(
        status({
          ...q,
          hold: {
            reason: "agent_unavailable",
            layer: null,
            message:
              "the agent cannot run: claude: Credit balance is too low. A workspace admin fixes it",
          },
        }),
      );
      expect(v.needs).toBe("human");
      expect(v.brief).toContain("Credit balance is too low");
      expect(v.brief).toContain("workspace admin");
    }),
  );

  it.effect("a_repo_whose_queue_does_not_run_needs_a_human_and_says_why (its brief)", () =>
    Effect.gen(function* () {
      const s = status(null);
      const v = yield* view({
        ...s,
        mergeloop: { ...s.mergeloop, state: "off", installed: false },
      });
      expect(v.brief).toContain("GitHub App is not installed");
      expect(v.exit_code).toBe(12);
    }),
  );

  it.effect("a_config_error_names_the_file_that_does_not_parse (its brief)", () =>
    Effect.gen(function* () {
      const s = status(null);
      const v = yield* view({
        ...s,
        mergeloop: {
          ...s.mergeloop,
          state: "paused",
          config_error: ".mergepatrol/mergepatrol.yml: bad yaml",
        },
      });
      expect(v.brief).toContain(".mergepatrol/mergepatrol.yml: bad yaml");
      expect(v.brief).not.toContain(".mergeloop/mergeloop.yml");
    }),
  );

  it.effect("an_ejection_whose_reason_ends_in_a_period_does_not_double_it", () =>
    Effect.gen(function* () {
      const ejected = yield* view(
        status(null),
        exit(4, "ejected", "the rebase failed: claude: Credit balance is too low."),
      );
      expect(ejected.brief).toContain("is too low. Fix the cause");
    }),
  );

  it.effect("a_pr_merged_outside_the_queue_briefs_merged (its brief)", () =>
    Effect.gen(function* () {
      const merged = yield* view(status(null), exit(8, "merged-outside", "abc"));
      expect(merged.brief).toContain("merged outside MergeLoop");
    }),
  );

  it.effect("acknowledging_removal_does_not_authorize_requeue (its brief)", () =>
    Effect.gen(function* () {
      const removed = yield* view(status(null), exit(8, "dequeued"));
      expect(removed.brief).toContain("mergeloop call queue_pull");
    }),
  );

  it.effect("a_layers_need_points_at_the_layer (its brief)", () =>
    Effect.gen(function* () {
      const v = yield* view(status(held("unresolved_threads", 4)));
      expect(v.brief).toContain("on #4, a layer of its stack");
      expect(v.brief).toContain("pullRequest(number: 4)");
      expect(v.brief.endsWith(`Then run \`${v.then}\`.`)).toBe(true);
    }),
  );

  it.effect("no_brief_leaves_a_placeholder_unfilled_and_a_threads_brief_names_its_pr", () =>
    Effect.gen(function* () {
      for (const reader of ["agent", "daemon"] as const) {
        for (const layer of [null, 4]) {
          for (const reason of REASONS) {
            const v = yield* view(status(held(reason, layer)), null, reader);
            expect([reason, layer, unfilled(v.brief)]).toEqual([reason, layer, undefined]);
            if (v.needs === "threads") {
              expect(v.brief).toContain(`review threads of #${layer ?? 6}:`);
            }
          }
        }
      }
    }),
  );

  it.effect("a_queued_prs_push_leaves_the_base_branch_to_mergeloop", () =>
    Effect.gen(function* () {
      for (const reason of ["review_changes", "unresolved_threads", "changes_requested"] as const) {
        const b = (yield* view(status(held(reason)))).brief;
        expect(b).toContain("push once");
        expect(b).toContain("Leave the base branch and its conflicts to MergeLoop.");
      }
    }),
  );

  it.effect("the_daemons_agent_changes_files_only_and_ends_with_what_the_daemon_posts", () =>
    Effect.gen(function* () {
      for (const [reason, kind] of [
        ["review_changes", "threads"],
        ["changes_requested", "changes"],
      ] as const) {
        const v = yield* view(status(held(reason, 4)), null, "daemon");
        expect(v.needs).toBe(kind);
        for (const said of [
          "do not commit, push, reply or resolve",
          "MERGELOOP_REPLY: <thread id>",
          "MERGELOOP_COMMIT: <subject>",
          "pullRequest(number: 4)",
          'repository(owner: "o", name: "r")',
        ]) {
          expect(v.brief).toContain(said);
        }
        for (const unsaid of ["push once", "Then run", "mentioning MergeLoop's App", "{"]) {
          expect(v.brief.replace(threads("o/r", 4), "").replace(args("o/r", 4), "")).not.toContain(
            unsaid,
          );
        }
      }
      const t = yield* view(status(held("unresolved_threads")), null, "daemon");
      expect(t.brief).toContain("MERGELOOP_RESOLVE: <thread id>");
      // Needs no agent works are as an agent reads them.
      const human = yield* view(status(held("review_required")), null, "daemon");
      expect(human.brief).toBe((yield* view(status(held("review_required")))).brief);
    }),
  );
});

describe("each brief, byte for byte the Rust's", () => {
  it("the templates are the Rust's consts", () => {
    for (const [name, text] of Object.entries(TEMPLATES)) {
      expect([name, text]).toEqual([name, rustConst(name)]);
    }
  });

  it.effect(
    "the threads and the daemon's briefs render as the Rust's `fill` renders its consts",
    () =>
      Effect.gen(function* () {
        for (const layer of [null, 4, 6]) {
          const pr = layer ?? 6;
          // The Rust's `fill`, in its order, then `{then}` for the threads brief.
          const rustFill = (text: string) =>
            text
              .replaceAll(
                "{on}",
                layer === null || layer === 6 ? "" : ` on #${layer}, a layer of its stack,`,
              )
              .replaceAll("{detail}", "the hold")
              .replaceAll("{repo}", "o/r")
              .replaceAll("{pr}", String(pr))
              .replaceAll("{threads}", threads("o/r", pr))
              .replaceAll("{args}", args("o/r", pr))
              .replaceAll("{after}", rustConst("DAEMON_AFTER"))
              .replaceAll("{REPLY}", "MERGELOOP_REPLY:")
              .replaceAll("{RESOLVE}", "MERGELOOP_RESOLVE:")
              .replaceAll("{COMMIT}", "MERGELOOP_COMMIT:");
          const agent = yield* view(status(held("unresolved_threads", layer)));
          expect(agent.brief).toBe(rustFill(rustConst("THREADS")).replaceAll("{then}", agent.then));
          const threadsBrief = yield* view(
            status(held("unresolved_threads", layer)),
            null,
            "daemon",
          );
          expect(threadsBrief.brief).toBe(rustFill(rustConst("DAEMON_THREADS")));
          const changes = yield* view(status(held("changes_requested", layer)), null, "daemon");
          expect(changes.brief).toBe(rustFill(rustConst("DAEMON_CHANGES")));
        }
      }),
  );

  it("each `format!` brief renders as the Rust's arm does: on a layer, on its own, and off one", () => {
    const then = "mergeloop o/r#6 --after abc";
    // 6 is the PR's own number: a need on its own layer names no layer.
    for (const layer of [null, 4, 6]) {
      const pr = layer ?? 6;
      const vars = {
        number: "6",
        pr: String(pr),
        repo: "o/r",
        args: args("o/r", pr),
        then,
        detail: "the hold",
        on: layer === null || layer === 6 ? "" : ` on #${layer}, a layer of its stack,`,
      };
      const arms: ReadonlyArray<readonly [Need["kind"], string]> = [
        ["queue", "Queue"],
        ["wait", "Wait"],
        ["changes", "Changes"],
        ["draft", "Draft"],
        ["review_failed", "ReviewFailed"],
        ["human", "Human"],
        ["ejected", "Ejected"],
        ["removed", "Removed"],
        ["merged", "Merged"],
        ["off", "Off"],
      ];
      for (const [kind, arm] of arms) {
        const need: Need = { kind, layer, detail: "the hold." };
        expect([kind, brief(need, status(null), then)]).toEqual([kind, rustBrief(arm, vars)]);
      }
      // The merged arm with no detail: merged outside MergeLoop.
      const at = RUST.indexOf("NeedKind::Merged if detail.is_empty() =>");
      const outside = /format!\(\s*"((?:[^"\\]|\\.)*)"/s.exec(RUST.slice(at))?.[1] ?? "";
      expect(brief({ kind: "merged", layer, detail: "" }, status(null), then)).toBe(
        rustText(outside).replace("{number}", "6"),
      );
    }
  });

  it.effect("a value holding `$&`, `$'` or a `{placeholder}` of its own comes out as written", () =>
    Effect.gen(function* () {
      for (const detail of ["costs $& and $' and $$", "names {repo} and {then} in it"]) {
        const q = held("unresolved_threads");
        const s = status({ ...q, hold: q.hold === null ? null : { ...q.hold, message: detail } });
        const agent = yield* view(s);
        expect(agent.brief).toContain(`hold the PR: ${detail}. Work each`);
        const daemon = yield* view(s, null, "daemon");
        expect(daemon.brief).toContain(`hold the PR: ${detail}. Work each`);
      }
    }),
  );

  it.effect("args, the threads command and the wait are the Rust's", () =>
    Effect.gen(function* () {
      expect(args("o/r", 4)).toBe(`'{"repo":"o/r","number":4}'`);
      const m = /format!\(\s*r#"((?:(?!"#).)*)"#/s.exec(RUST.slice(RUST.indexOf("fn threads(")));
      const rust = (m?.[1] ?? "")
        .replace("{owner}", "o")
        .replace("{name}", "r")
        .replace("{pr}", "4")
        .replaceAll("{{", "{")
        .replaceAll("}}", "}");
      expect(threads("o/r", 4)).toBe(rust);
      const seen = yield* view(status(held("unresolved_threads")));
      expect(waiting(seen).brief).toBe(
        `Nothing new since \`${seen.id}\`. Run \`${seen.then}\` again.`,
      );
      expect([waiting(seen).needs, waiting(seen).exit_code]).toEqual(["wait", 0]);
    }),
  );
});

describe("the brief of a review whose post was given up", () => {
  it("is its own: the retry with its arguments, the stack's layer, and what a refusal or spent retries leave", () => {
    const then = "mergeloop o/r#6 --after abc";
    for (const layer of [null, 4]) {
      const need: Need = { kind: "review_failed", layer, detail: "the hold", unposted: true };
      const pr = layer ?? 6;
      const on = layer === null ? "" : " on #4, a layer of its stack,";
      expect(brief(need, status(null), then)).toBe(
        `MergeLoop's review${on} could not be posted in full on GitHub. If you authored #${pr}, post it again with \`mergeloop call retry_agent_review '{"repo":"o/r","number":${pr}}'\`, which runs no review, then run \`${then}\`. If the retry is refused as you are not its author, tell the user its author can post it again the same way, or push to #${pr} to have it reviewed again, then run \`${then}\` in the background. If its retries are spent, push to #${pr}, and it is reviewed again; then run \`${then}\`.`,
      );
    }
  });
});
