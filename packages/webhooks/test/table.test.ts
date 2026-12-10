// Every row of the table against the Rust. `fixtures/table-cases.json` holds deliveries;
// `fixtures/rust-table.json` is what `crates/web/src/webhook.rs` makes of each, its functions
// copied verbatim into `fixtures/rust-table.rs` and run over the cases, serde_json taking or
// refusing each body as the Rust is built. Then the rows the Rust does not have: the rereads.

import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { CAPS, MAX_SUITE_PRS, readPayload } from "../src/payload.ts";
import { configAfterPush, PUSH_COMMITS_CAP, plan, TABLE } from "../src/table.ts";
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
 * Where this differs from the Rust on purpose, and what it does instead.
 * - A PR number past 2^53 - 1 reads as none: JavaScript would hold another number than GitHub
 *   sent (the Rust's own answer, printed as JSON, shows it: `9007199254740992` for
 *   `pull:9007199254740993`), and a mark on the wrong PR is worse than none.
 * - A label past its cap (1024 bytes as written; GitHub's labels are 50 characters at most) reads
 *   as no label: no `labeled`, and no `forkLabeled`.
 */
const DIFFERS: {
  readonly [name: string]: {
    readonly changes?: unknown;
    readonly labeled?: unknown;
    readonly forkLabeled?: unknown;
  };
} = {
  "a PR numbered past 2^53": { changes: [{ kind: "values_under", prefix: "stack:" }] },
  "a label past its cap": { labeled: null, forkLabeled: null },
};

const ALL = cases as ReadonlyArray<Case>;
const byName = new Map((rust as ReadonlyArray<{ readonly name: string }>).map((r) => [r.name, r]));

/** The payload of `s`, which must be JSON. */
const of = (s: string) => {
  const p = readPayload(bytes(s));
  if (p === undefined) throw new Error(`not JSON: ${s}`);
  return p;
};

const BASE7 = '"installation":{"id":7},"repository":{"id":42,"full_name":"o/r"}';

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
      const differs = DIFFERS[c.name];
      const payload = readPayload(caseBytes(c));
      expect(payload !== undefined).toBe(want.json);
      if (payload === undefined) return;
      const p = plan(c.event ?? undefined, payload);
      expect(Option.isSome(p.door)).toBe(want.queue);
      if (Option.isNone(p.door)) return;
      const d = p.door.value;
      expect(d.changes).toEqual(differs?.changes ?? want.changes);
      expect(Option.getOrNull(d.pushed)).toEqual(want.pushed);
      expect(Option.getOrNull(d.labeled)).toEqual(
        differs && "labeled" in differs ? differs.labeled : want.labeled,
      );
      expect(Option.getOrNull(d.forkLabeled)).toEqual(
        differs && "forkLabeled" in differs ? differs.forkLabeled : want.forkLabeled,
      );
      if (c.event === "push") expect(configAfterPush(payload) ?? null).toEqual(want.hasConfig);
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
      const p = plan(event, of(`{${BASE7}}`));
      expect(Option.getOrThrow(p.door).changes).toContainEqual({
        kind: "values_under",
        prefix: "rules:",
      });
    }
  });

  // Rust: `a_change_to_the_repos_settings_reads_the_repo_again`.
  it("aChangeToTheReposSettingsReadsTheRepoAgain", () => {
    const changes = (action: string) =>
      Option.getOrThrow(plan("repository", of(`{"action":"${action}",${BASE7}}`)).door).changes;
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
            of(
              `{"action":"${action}","label":{"name":"mergeloop"},"pull_request":{"number":5,"state":"${state}"},${BASE7}}`,
            ),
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
        of(`{"action":"edited","installation":{"id":7},"repository":{${id}"full_name":"o/r"}}`),
      );
      expect(Option.isNone(p.door), id).toBe(true);
    }
  });

  // Not in the Rust: installation 0 is no installation GitHub has; the door's message needs one.
  it("installationZeroReachesNoQueue", () => {
    const p = plan(
      "repository",
      of('{"action":"deleted","installation":{"id":0},"repository":{"id":42,"full_name":"o/r"}}'),
    );
    expect(Option.isNone(p.door)).toBe(true);
    expect(p.rereads).toEqual([]);
  });

  // Mutation pass: a repository id of 0 is none, for the rereads too.
  it("repositoryIdZeroAsksNothing", () => {
    const p = plan(
      "repository",
      of('{"action":"deleted","installation":{"id":7},"repository":{"id":0,"full_name":"o/r"}}'),
    );
    expect(p.rereads).toEqual([]);
  });

  // Mutation pass: the config file's last touch, folded. A second list of commits starts over; a
  // commit that adds and removes a path adds it, as `config_after_push` reads added first.
  it("theConfigFilesLastTouchFolds", () => {
    const push = (commits: string) =>
      of(
        `{"ref":"refs/heads/main","installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"},${commits}}`,
      );
    const C = '".mergeloop/mergeloop.yml"';
    expect(push(`"commits":[{"added":[${C}]}],"commits":[]`).configTouches).toEqual([null, null]);
    expect(configAfterPush(push(`"commits":[{"added":[${C}],"removed":[${C}]}]`))).toBe(true);
  });

  // Mutation pass: a suite of exactly `MAX_SUITE_PRS` PRs has each marked.
  it("aSuiteOfExactlyItsCapHasEachMarked", () => {
    const prs = Array.from({ length: MAX_SUITE_PRS }, (_, i) => `{"number":${i + 1}}`).join(",");
    const p = plan(
      "check_suite",
      of(`{"action":"completed",${BASE7},"check_suite":{"head_sha":"s","pull_requests":[${prs}]}}`),
    );
    expect(Option.getOrThrow(p.door).changes.filter((c) => c.kind === "pr").length).toBe(
      MAX_SUITE_PRS,
    );
  });

  // Mutation pass: a label and a ref just under their caps, every character escaped, are read.
  // The caps' numbers are part of the contract, so stated here as numbers.
  it("aLabelAndARefJustUnderTheirCapsAreRead", () => {
    expect([CAPS.label, CAPS.ref, MAX_SUITE_PRS]).toEqual([1024, 4096, 100]);
    // `\u0041` is 6 bytes as written: as many as fit, then plain letters to the cap.
    const escaped = (cap: number) =>
      `${"\\u0041".repeat(Math.floor(cap / 6))}${"B".repeat(cap % 6)}`;
    const text = (cap: number) => `${"A".repeat(Math.floor(cap / 6))}${"B".repeat(cap % 6)}`;
    const label = escaped(CAPS.label);
    const labeled = plan(
      "pull_request",
      of(
        `{"action":"labeled",${BASE7},"pull_request":{"number":3,"state":"open"},"label":{"name":"${label}"}}`,
      ),
    );
    expect(Option.getOrThrow(Option.getOrThrow(labeled.door).labeled).label).toBe(text(CAPS.label));
    const refPrefix = "refs/heads/";
    const branch = escaped(CAPS.ref - refPrefix.length);
    const pushed = plan("push", of(`{"ref":"${refPrefix}${branch}",${BASE7},"commits":[]}`));
    expect(Option.getOrThrow(pushed.door).changes).toEqual([
      { kind: "value", key: `ref:${text(CAPS.ref - refPrefix.length)}` },
    ]);
    // One byte more is past the cap: no label, no ref.
    const over = plan(
      "pull_request",
      of(
        `{"action":"labeled",${BASE7},"pull_request":{"number":3,"state":"open"},"label":{"name":"${label}B"}}`,
      ),
    );
    expect(Option.getOrThrow(over.door).labeled).toEqual(Option.none());
  });

  // Mutation pass: a suite's first `MAX_SUITE_PRS` PRs are marked, no more.
  it("aSuitesPrsAreMarkedUpToTheirCap", () => {
    const prs = Array.from({ length: MAX_SUITE_PRS + 1 }, (_, i) => `{"number":${i + 1}}`).join(
      ",",
    );
    const p = plan(
      "check_suite",
      of(`{"action":"completed",${BASE7},"check_suite":{"head_sha":"s","pull_requests":[${prs}]}}`),
    );
    const marked = Option.getOrThrow(p.door).changes.filter((c) => c.kind === "pr");
    expect(marked.length).toBe(MAX_SUITE_PRS);
    expect(marked.at(-1)).toEqual({ kind: "pr", number: MAX_SUITE_PRS });
  });

  // Not in the Rust: the queue it reaches is the payload's own repository, under the payload's
  // own installation, and so is what it asks to read again.
  it("actsOnlyUnderThePayloadsInstallation", () => {
    const p = plan(
      "repository",
      of('{"action":"deleted","installation":{"id":8},"repository":{"id":42,"full_name":"o/r"}}'),
    );
    expect(Option.getOrThrow(p.door).target).toMatchObject({ installationId: 8, repoId: 42 });
    expect(p.rereads).toEqual([{ kind: "repository", installationId: 8, repoId: 42 }]);
  });
});

describe("the table's rereads, not in the Rust", () => {
  const rereads = (event: string, body: string) => plan(event, of(body)).rereads;
  const repo = [{ kind: "repository", installationId: 7, repoId: 42 }];
  const installation = [{ kind: "installation", installationId: 7 }];
  // Differs from the Rust on purpose: the Rust wrote `has_config` from the push; here a push
  // asks for the repository to be read again unless the payload itself shows the config file
  // untouched (`pushLeavesConfig`).
  const plain = (
    ref: string,
    commits: string,
    flags = '"forced":false,"created":false,"deleted":false',
  ) =>
    `{"ref":"${ref}",${flags},"installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"},"commits":[${commits}]}`;
  const C = '".mergeloop/mergeloop.yml"';
  const L = '".mergepatrol/mergepatrol.yml"';

  it("aPushAsksUnlessItShowsTheConfigFileUntouched", () => {
    // Touching a config path, either one, either way: asks.
    for (const commit of [
      `{"added":[${C}]}`,
      `{"modified":[${L}]}`,
      `{"removed":[${L}]}`,
      `{"added":[${C}]},{"removed":[${C}]}`,
    ]) {
      expect(rereads("push", plain("refs/heads/main", commit)), commit).toEqual(repo);
    }
    // Shown untouched: another file on the default branch; anything on another branch or a tag.
    expect(rereads("push", plain("refs/heads/main", '{"added":["a.txt"]}'))).toEqual([]);
    expect(rereads("push", plain("refs/heads/topic", `{"added":[${C}]}`))).toEqual([]);
    expect(rereads("push", plain("refs/heads/topic", "", '"forced":true'))).toEqual([]);
    expect(rereads("push", plain("refs/tags/v1", ""))).toEqual([]);
  });

  // Each push whose payload cannot show the file untouched asks.
  it("aPushThatCannotTellAsks", () => {
    const other = '{"added":["a.txt"]}';
    const cases = {
      forced: plain("refs/heads/main", other, '"forced":true,"created":false,"deleted":false'),
      created: plain("refs/heads/main", other, '"forced":false,"created":true,"deleted":false'),
      deleted: plain("refs/heads/main", other, '"forced":false,"created":false,"deleted":true'),
      "no flags": plain("refs/heads/main", other, '"x":1'),
      "a flag no boolean": plain(
        "refs/heads/main",
        other,
        '"forced":"no","created":false,"deleted":false',
      ),
      "no commits": plain("refs/heads/main", ""),
      "commits no list": `{"ref":"refs/heads/main","forced":false,"created":false,"deleted":false,"installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"},"commits":{}}`,
      "at GitHub's cap": plain("refs/heads/main", Array(PUSH_COMMITS_CAP).fill(other).join(",")),
      "no default branch": `{"ref":"refs/heads/main","forced":false,"created":false,"deleted":false,"installation":{"id":7},"repository":{"id":42,"full_name":"o/r"},"commits":[${other}]}`,
      "a ref past its cap": plain(`refs/heads/${"x".repeat(5000)}`, other),
    };
    for (const [name, body] of Object.entries(cases)) {
      expect(rereads("push", body), name).toEqual(repo);
    }
    // One under the cap is a whole list.
    expect(
      rereads(
        "push",
        plain(
          "refs/heads/main",
          Array(PUSH_COMMITS_CAP - 1)
            .fill(other)
            .join(","),
        ),
      ),
    ).toEqual([]);
  });

  it("aRepositoryEventAsksForTheRepository", () => {
    for (const action of [
      "renamed",
      "transferred",
      "deleted",
      "edited",
      "privatized",
      "publicized",
    ]) {
      expect(rereads("repository", `{"action":"${action}",${BASE7}}`), action).toEqual(repo);
    }
    for (const action of ["archived", "unarchived", "created"]) {
      expect(rereads("repository", `{"action":"${action}",${BASE7}}`), action).toEqual([]);
    }
    // By its id alone: a name that does not parse still asks.
    expect(
      rereads("repository", '{"action":"deleted","installation":{"id":7},"repository":{"id":42}}'),
    ).toEqual(repo);
  });

  it("anAccountRenamedAsksForTheInstallation", () => {
    expect(
      rereads(
        "installation_target",
        '{"action":"renamed","installation":{"id":7},"account":{"login":"o2"},"changes":{"login":{"from":"o"}}}',
      ),
    ).toEqual(installation);
    expect(rereads("installation_target", '{"action":"other","installation":{"id":7}}')).toEqual(
      [],
    );
  });

  it("anInstallationEventAsksForTheInstallation", () => {
    for (const action of [
      "created",
      "deleted",
      "suspend",
      "unsuspend",
      "new_permissions_accepted",
    ]) {
      expect(
        rereads("installation", `{"action":"${action}","installation":{"id":7}}`),
        action,
      ).toEqual(installation);
    }
    expect(rereads("installation", '{"action":"other","installation":{"id":7}}')).toEqual([]);
    for (const action of ["added", "removed"]) {
      const list = Array.from(
        { length: 1000 },
        (_, i) => `{"id":${i + 1},"full_name":"o/r${i}"}`,
      ).join(",");
      // One request, however many repositories the delivery lists.
      expect(
        rereads(
          "installation_repositories",
          `{"action":"${action}","installation":{"id":7},"repositories_${action}":[${list}]}`,
        ),
        action,
      ).toEqual(installation);
    }
    expect(
      rereads("installation_repositories", '{"action":"other","installation":{"id":7}}'),
    ).toEqual([]);
  });

  it("noOtherEventAsks", () => {
    for (const event of Object.keys(TABLE)) {
      if (
        [
          "push",
          "repository",
          "installation",
          "installation_repositories",
          "installation_target",
        ].includes(event)
      )
        continue;
      expect(rereads(event, `{"action":"deleted",${BASE7}}`), event).toEqual([]);
    }
  });
});
