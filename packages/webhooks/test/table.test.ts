// Every row of the table against the Rust. `fixtures/table-cases.json` holds deliveries;
// `fixtures/rust-table.json` is what `crates/web/src/webhook.rs` makes of each, its functions
// copied verbatim into `fixtures/rust-table.rs` and run over the cases. The JSON grammar's cases
// are in `json.test.ts`.

import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { pick } from "../src/json.ts";
import { SHAPE } from "../src/payload.ts";
import { plan, TABLE } from "../src/table.ts";
import rust from "./fixtures/rust-table.json" with { type: "json" };
import cases from "./fixtures/table-cases.json" with { type: "json" };
import { bytes } from "./support.ts";

interface Case {
  readonly name: string;
  readonly event: string | null;
  readonly body?: string;
  readonly bodyHex?: string;
}

const caseBytes = (c: Case): Uint8Array =>
  c.bodyHex === undefined
    ? bytes(c.body ?? "")
    : Uint8Array.from(c.bodyHex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

/**
 * Where this differs from the Rust on purpose, and what it does instead. A PR number past 2^53 - 1
 * reads as none: JavaScript would hold another number than GitHub sent (the Rust's own answer,
 * printed as JSON, shows it: `9007199254740992` for `pull:9007199254740993`), and a mark on the
 * wrong PR is worse than none, which the queue's next full read covers.
 */
const DIFFERS: { readonly [name: string]: { readonly changes: unknown } } = {
  "a PR numbered past 2^53": { changes: [{ kind: "values_under", prefix: "stack:" }] },
};

const ALL = cases as ReadonlyArray<Case>;
const byName = new Map((rust as ReadonlyArray<{ readonly name: string }>).map((r) => [r.name, r]));

describe("the event table, against the Rust", () => {
  it("has the Rust's answer for every case", () => {
    expect(byName.size).toBe(ALL.length);
  });

  for (const c of ALL) {
    it(c.name, () => {
      const want = byName.get(c.name) as unknown as {
        json: boolean;
        queue?: boolean;
        changes?: unknown;
        hasConfig?: boolean | null;
        pushed?: unknown;
        labeled?: unknown;
        forkLabeled?: unknown;
      };
      const payload = pick(caseBytes(c), SHAPE);
      expect(payload !== undefined).toBe(want.json);
      if (payload === undefined) return;
      const p = plan(c.event ?? undefined, payload);
      expect(Option.isSome(p.door)).toBe(want.queue);
      if (Option.isNone(p.door)) return;
      const d = p.door.value;
      expect(d.changes).toEqual(DIFFERS[c.name]?.changes ?? want.changes);
      expect(Option.getOrNull(d.pushed)).toEqual(want.pushed);
      expect(Option.getOrNull(d.labeled)).toEqual(want.labeled);
      expect(Option.getOrNull(d.forkLabeled)).toEqual(want.forkLabeled);
      const has = p.records.find((r) => r.kind === "hasConfig");
      expect(has?.kind === "hasConfig" ? has.has : null).toEqual(want.hasConfig);
    });
  }

  it("covers every row", () => {
    const events = new Set(ALL.map((c) => c.event));
    for (const event of Object.keys(TABLE)) expect(events.has(event), event).toBe(true);
  });

  // The events the Rust subscribes to (`WEBHOOK_EVENTS` in `crates/github/src/setup.rs`) all
  // have a row, the ones it ignores on purpose too.
  it("has a row for every event the App subscribes to", () => {
    const subscribed = [
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
      "pull_request_review_thread",
      "issue_comment",
      "push",
      "check_suite",
      "check_run",
      "status",
      "workflow_run",
      "branch_protection_rule",
      "repository_ruleset",
      "repository",
      "issues",
    ];
    for (const e of subscribed) expect(Object.hasOwn(TABLE, e), e).toBe(true);
    // And those GitHub sends every App, subscribed or not.
    expect(Object.hasOwn(TABLE, "installation")).toBe(true);
    expect(Object.hasOwn(TABLE, "installation_repositories")).toBe(true);
  });

  // Rust: `a_ruleset_change_clears_the_branch_rules`.
  it("aRulesetChangeClearsTheBranchRules", () => {
    for (const event of ["repository_ruleset", "branch_protection_rule"]) {
      const p = plan(event, pick(bytes(`{${BASE7}}`), SHAPE) ?? {});
      expect(Option.getOrThrow(p.door).changes).toContainEqual({
        kind: "values_under",
        prefix: "rules:",
      });
    }
  });

  // Rust: `a_change_to_the_repos_settings_reads_the_repo_again`.
  it("aChangeToTheReposSettingsReadsTheRepoAgain", () => {
    const changes = (action: string) =>
      Option.getOrThrow(
        plan("repository", pick(bytes(`{"action":"${action}",${BASE7}}`), SHAPE) ?? {}).door,
      ).changes;
    expect(changes("edited")).toEqual([{ kind: "repo" }]);
    expect(changes("privatized")).toEqual([{ kind: "repo" }]);
    expect(changes("renamed")).toEqual([]);
  });

  // Rust: `a_label_on_an_open_pr_is_heard`.
  it("aLabelOnAnOpenPrIsHeard", () => {
    const labeled = (action: string, state: string) =>
      Option.getOrNull(
        Option.getOrThrow(
          plan(
            "pull_request",
            pick(
              bytes(
                `{"action":"${action}","label":{"name":"mergeloop"},"pull_request":{"number":5,"state":"${state}"},${BASE7}}`,
              ),
              SHAPE,
            ) ?? {},
          ).door,
        ).labeled,
      );
    expect(labeled("labeled", "open")).toEqual({ number: 5, label: "mergeloop" });
    expect(labeled("unlabeled", "open")).toBeNull();
    expect(labeled("labeled", "closed")).toBeNull();
  });

  // Not in the Rust: a delivery that names no repository id reaches no queue, as the queue's
  // object is keyed by it. GitHub's payloads always carry it.
  it("aRepositoryWithoutAnIdReachesNoQueue", () => {
    for (const id of ["", '"id":"42",', '"id":0,', '"id":-1,']) {
      const p = plan(
        "pull_request",
        pick(
          bytes(
            `{"action":"edited","installation":{"id":7},"repository":{${id}"full_name":"o/r"}}`,
          ),
          SHAPE,
        ) ?? {},
      );
      expect(Option.isNone(p.door), id).toBe(true);
    }
  });

  // Not in the Rust: installation 0 is no installation GitHub has; the door's message needs one.
  it("installationZeroReachesNoQueue", () => {
    const p = plan(
      "pull_request",
      pick(
        bytes(
          '{"action":"edited","installation":{"id":0},"repository":{"id":42,"full_name":"o/r"}}',
        ),
        SHAPE,
      ) ?? {},
    );
    expect(Option.isNone(p.door)).toBe(true);
  });

  // Only a removal retires: an `added` that carries a removed list writes nothing.
  it("onlyARemovalRetires", () => {
    const body = (action: string) =>
      bytes(
        `{"action":"${action}","installation":{"id":7},"repositories_removed":[{"id":42,"full_name":"o/r"}]}`,
      );
    expect(plan("installation_repositories", pick(body("added"), SHAPE) ?? {}).records).toEqual([]);
    expect(plan("installation_repositories", pick(body("removed"), SHAPE) ?? {}).records).toEqual([
      { kind: "forget", installationId: 7, repoId: 42 },
    ]);
  });

  // Not in the Rust: the queue it reaches is the payload's own repository, under the payload's
  // own installation, and its records are under that installation alone.
  it("actsOnlyUnderThePayloadsInstallation", () => {
    const p = plan(
      "repository",
      pick(
        bytes(
          '{"action":"deleted","installation":{"id":8},"repository":{"id":42,"full_name":"o/r"}}',
        ),
        SHAPE,
      ) ?? {},
    );
    expect(Option.getOrThrow(p.door).target).toMatchObject({ installationId: 8, repoId: 42 });
    expect(p.records).toEqual([{ kind: "forget", installationId: 8, repoId: 42 }]);
  });
});

const BASE7 = '"installation":{"id":7},"repository":{"id":42,"full_name":"o/r"}';
