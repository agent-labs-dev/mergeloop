import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RepoName } from "../src/repo.ts";
import * as R from "../src/review.ts";
import * as S from "../src/reviewSettings.ts";

const decodeFinding = (json: unknown): R.Finding => Schema.decodeUnknownSync(R.Finding)(json);
const toJson = <T, E>(schema: Schema.Codec<T, E>, value: T): string =>
  JSON.stringify(Schema.encodeSync(schema)(value));
const fromJson = <T, E>(schema: Schema.Codec<T, E>, json: string): T =>
  Schema.decodeUnknownSync(schema)(JSON.parse(json));

const finding = (kind: S.Kind, confidence: number, lean: R.Lean): R.Finding => ({
  id: "f1",
  kind,
  title: "t",
  file: Option.none(),
  line: Option.none(),
  confidence,
  lean,
  finding: "",
  unsure: "",
  checked: [],
  would_clear: "",
  suggestion: "",
  evidence: Option.some({ ...R.EVIDENCE_DEFAULT, command: "cargo test", failed: true }),
  needs_human: false,
  verified: Option.none(),
  settled: Option.none(),
  code: [],
  related: [],
  also_at: [],
});

const votes = (verdicts: ReadonlyArray<R.Verdict>): Array<R.Vote> =>
  verdicts.map((verdict) => ({ verdict, why: "w" }));

const judged = (id: string, title: string, lean: R.Lean): R.Judged => ({
  finding: { ...finding("other", 90, lean), id, title },
  asked: false,
  sent_back: false,
  withdrawn: false,
  threaded: false,
  bar: S.barFrom(80),
  outcome: Option.none(),
});

const again = (title: string, lean: R.Lean, settled: Option.Option<R.Settled>): R.Finding => ({
  ...finding("other", 90, lean),
  title,
  settled,
});

const at = (
  title: string,
  kind: S.Kind,
  file: string,
  line: number,
  lean: R.Lean,
  confidence: number,
): R.Finding => ({
  ...finding(kind, confidence, lean),
  title,
  file: Option.some(file),
  line: Option.some(line),
  evidence: Option.none(),
});

const back = (id: string, title: string): R.Judged => ({
  ...judged(id, title, "change"),
  sent_back: true,
});

const s = S.DEFAULT_SETTINGS;

describe("review", () => {
  it("aFindingNamesEveryPlaceItsBugIs", () => {
    const f = decodeFinding({
      kind: "other",
      title: "t",
      file: "a.rs",
      line: 3,
      confidence: 90,
      lean: "change",
      finding: "f",
      also_at: [{ file: "b.rs", line: 9 }, { file: "c.rs" }],
    });
    expect(R.places(f)).toEqual(["a.rs:3", "b.rs:9", "c.rs"]);
    // A review stored before `also_at` reads as one place.
    const old = decodeFinding({
      kind: "other",
      title: "t",
      file: "a.rs",
      confidence: 90,
      lean: "change",
      finding: "f",
    });
    expect(R.places(old)).toEqual(["a.rs"]);
    // One about the whole PR is at no place.
    expect(R.places(finding("other", 90, "change"))).toEqual([]);
  });

  it("changesGoBackToTheAuthorAndOnlyCallsTheyCannotMakeGoToAHuman", () => {
    expect(s.enabled).toBe(true);
    expect(R.route(s, finding("other", 60, "fine"))).toBe("cleared");
    expect(R.route(s, finding("other", 80, "change"))).toBe("author");
    // Under the bar, a change is a note.
    expect(R.route(s, finding("other", 79, "change"))).toBe("cleared");
    // A change that shows no test, repro or run result is a note, however sure.
    const bare = { ...finding("other", 100, "change"), evidence: Option.none() };
    expect(R.route(s, bare)).toBe("cleared");
    // What hurts more goes back on less certainty.
    expect(R.route(s, finding("security", 60, "change"))).toBe("author");
    const call = { ...finding("other", 100, "change"), needs_human: true };
    expect(R.route(s, call)).toBe("human");
    // However sure, and however it leans: migrations always ask.
    expect(R.route(s, finding("migrations", 100, "fine"))).toBe("human");
  });

  it("aPreExistingBugIsANoteThatNeverHoldsThePr", () => {
    // However sure, of whatever kind, and whatever else it says: the PR did not bring it.
    for (const kind of S.KIND_ALL) {
      const f = { ...finding(kind, 100, "pre_existing"), needs_human: true };
      expect(R.route(s, f), kind).toBe("cleared");
      const j = R.judge(s, [f]);
      expect(R.reviewStatus(j, false), kind).toBe("approved");
    }
  });

  it("aPreExistingBugLinksToAnIssueFilledInFromIt", () => {
    const repo = Option.getOrThrow(RepoName.parse("o/r"));
    let f: R.Finding = {
      ...finding("other", 90, "pre_existing"),
      title: "Retry & loop",
      file: Option.some("src/a.rs"),
      line: Option.some(7),
      finding: "It spins.",
    };
    expect(R.issueUrl(f, repo, 12)).toEqual(
      Option.some(
        "https://github.com/o/r/issues/new?title=Retry%20%26%20loop&body=%60src%2Fa.rs%3A7%60%0A%0AIt%20spins.%0A%0AFound%20by%20MergeLoop%27s%20review%20of%20%2312%2C%20which%20did%20not%20bring%20it.",
      ),
    );
    // Only a pre-existing one: the rest are the PR's to settle.
    expect(R.issueUrl(finding("other", 90, "change"), repo, 12)).toEqual(Option.none());
    // However long, and in whatever script, the agent wrote.
    f = { ...f, title: "\u{1F41B}".repeat(10_000), finding: "é".repeat(10_000) };
    const long = Option.getOrThrow(R.issueUrl(f, repo, 12));
    expect(long.length).toBeLessThanOrEqual(R.ISSUE_URL_CHARS);
    expect(long).toContain("%2312");
    // A bug that recurs is filed once, with every place it is.
    const many: R.Finding = {
      ...finding("other", 90, "pre_existing"),
      file: Option.some("a.rs"),
      line: Option.some(7),
      also_at: [{ file: "b.rs", line: Option.some(2), code: [] }],
    };
    const url = Option.getOrThrow(R.issueUrl(many, repo, 12));
    expect(url).toContain("body=%60a.rs%3A7%60%2C%20%60b.rs%3A2%60%0A%0A");
  });

  it("aChangeNeedsACommandMergeloopSawFailUnlessItIsASecurityOne", () => {
    for (const kind of ["other", "dependencies", "public_api"] as const) {
      let f: R.Finding = { ...finding(kind, 100, "change"), evidence: Option.none() };
      expect(R.route(s, f), kind).toBe("cleared");
      // What the agent says it ran is not evidence: only MergeLoop's run is.
      const said: R.Evidence = {
        ...R.EVIDENCE_DEFAULT,
        command: "cargo test -p core retry",
        output: "test retry ... FAILED",
      };
      f = { ...f, evidence: Option.some(said) };
      expect(R.route(s, f), kind).toBe("cleared");
      f = { ...f, evidence: Option.some({ ...said, failed: true }) };
      expect(R.route(s, f), kind).toBe("author");
    }
    // A human is still asked about a change the author cannot make, evidence or not.
    const call: R.Finding = {
      ...finding("public_api", 100, "change"),
      evidence: Option.none(),
      needs_human: true,
    };
    expect(R.route(s, call)).toBe("human");
  });

  it("aSecurityChangeWithNoEvidenceGoesBackOnlyIfEnoughFreshAgentsAgree", () => {
    let hole: R.Finding = { ...finding("security", 100, "change"), evidence: Option.none() };
    // One agent's word is a note.
    expect(R.wantsVotes(hole, "standard")).toBe(true);
    expect(R.route(s, hole)).toBe("cleared");
    const panel = R.PANEL_FINDING;
    const cases: ReadonlyArray<[ReadonlyArray<R.Verdict>, R.Route]> = [
      [["holds", "holds", "does_not_hold"], "author"],
      [["holds", "does_not_hold", "abstained"], "cleared"],
      [["holds", "abstained", "abstained"], "cleared"],
      [["holds", "holds", "holds"], "author"],
    ];
    for (const [cast, route] of cases) {
      hole = { ...hole, verified: Option.some(R.verdict(panel, votes(cast))) };
      expect(R.route(s, hole), cast.join()).toBe(route);
    }
    // Only the panel's seats vote: more votes posted do not outvote it.
    const stuffed = R.verdict(
      panel,
      votes(["does_not_hold", "does_not_hold", "holds", "holds", "holds"]),
    );
    expect(stuffed.votes.length).toBe(3);
    expect(R.upheld(stuffed)).toBe(false);
    // Evidence MergeLoop saw fail shows it without a vote, as for any kind.
    const shown = finding("security", 100, "change");
    expect(R.wantsVotes(shown, "deep")).toBe(false);
    expect(R.route(s, shown)).toBe("author");
    // At standard depth only a security change waits on votes: another kind needs evidence.
    const other: R.Finding = { ...finding("other", 100, "change"), evidence: Option.none() };
    expect(!R.wantsVotes(other, "standard") && !R.wantsVotes(other, "quick")).toBe(true);
    expect(R.route(s, other)).toBe("cleared");
    // Nothing to vote on where the votes would not change the route.
    const call = { ...hole, needs_human: true };
    const fine: R.Finding = { ...hole, lean: "fine" };
    expect(!R.wantsVotes(call, "deep") && !R.wantsVotes(fine, "deep")).toBe(true);
  });

  it("aReviewWaitsForAHumanThenTheAuthorThenLetsThePrOn", () => {
    const fine = R.judge(s, [finding("other", 90, "fine")]);
    expect(R.reviewStatus(fine, false)).toBe("approved");
    expect(R.reviewStatus(fine, true)).toBe("failed");
    const sent = R.judge(s, [finding("other", 90, "fine"), finding("other", 90, "change")]);
    expect(R.reviewStatus(sent, false)).toBe("changes");
    const call = { ...finding("other", 90, "change"), needs_human: true };
    const both = R.judge(s, [finding("other", 90, "change"), call]);
    expect(R.reviewStatus(both, false)).toBe("asks");
  });

  it("theNextReviewSettlesWhatTheLastHeldThePrFor", () => {
    const asked = (id: string, title: string): R.Judged => ({
      ...judged(id, title, "change"),
      asked: true,
    });
    const last = [
      back("f1", "Retry never stops"),
      back("f2", "The lock races"),
      back("f3", "The cache leaks"),
      asked("f4", "The flag is public"),
      asked("f5", "The schema drops a column"),
      judged("f6", "Tests pass", "fine"),
      { ...back("f7", "Withdrawn already"), outcome: Option.some<R.Outcome>("wrong") },
      back("f8", "Not raised again"),
    ];
    const answers: R.Answers = new Map<string, R.Answer>([
      ["f4", { call: "change", note: "" }],
      ["f5", { call: "fine" }],
    ]);
    const now = [
      // The same title, however it is cased or spaced.
      again(" retry never stops", "fine", Option.some("fixed")),
      again("The lock races", "fine", Option.some("intended")),
      again("The cache leaks", "change", Option.none()),
      // Reported fine without saying why: the prompt asks a fixed one be reported so.
      again("The flag is public", "fine", Option.none()),
      again("The schema drops a column", "fine", Option.some("fixed")),
      again("Tests pass", "fine", Option.some("fixed")),
      again("Withdrawn already", "fine", Option.some("fixed")),
    ];
    expect(R.settledBy(last, answers, now)).toEqual([
      ["f1", "fixed"],
      ["f2", "intended"],
      ["f4", "fixed"],
    ]);
  });

  it("aLaterReviewsOutcomeCarriesBackToTheSameOpenFinding", () => {
    const before = [back("f1", "Retry never stops"), back("f2", "The lock races")];
    const after = [...before];
    after[0] = R.settle(after[0] as R.Judged, "wrong");
    const settled = R.newlySettled(before, after);
    expect(settled).toEqual([["Retry never stops", "wrong"]]);
    // Settled already: no news.
    expect(R.newlySettled(after, after)).toEqual([]);

    const earlier = [
      back("f3", " retry NEVER stops"),
      { ...back("f4", "Retry never stops"), outcome: Option.some<R.Outcome>("fixed") },
      back("f5", "The lock races"),
      // Not held for a change: nothing to settle.
      judged("f6", "Retry never stops", "change"),
    ];
    const [carried, changed] = R.carryBack(earlier, new Map(), settled);
    expect(changed).toBe(true);
    expect(carried.map((j) => j.outcome)).toEqual([
      Option.some("wrong"),
      Option.some("fixed"),
      Option.none(),
      Option.none(),
    ]);
    expect(R.carryBack(carried.slice(2), new Map(), settled)[1]).toBe(false);
  });

  it("anOutcomeIsSetOnce", () => {
    let j = judged("f1", "t", "change");
    j = R.settle(j, "wrong");
    j = R.settle(j, "fixed");
    expect(j.outcome).toEqual(Option.some("wrong"));
  });

  it("aHumanWhoCallsAChangeFineDismissesIt", () => {
    const findings: Array<R.Judged> = [
      { ...judged("f1", "a", "change"), asked: true },
      { ...judged("f2", "b", "change"), asked: true },
      // A question about what the agent found fine is no change to dismiss.
      { ...judged("f3", "c", "fine"), asked: true },
    ];
    const answers: R.Answers = new Map<string, R.Answer>([
      ["f1", { call: "fine" }],
      ["f2", { call: "change", note: "" }],
      ["f3", { call: "fine" }],
    ]);
    const settled = R.settleAnswers(findings, answers);
    expect(settled.map((f) => f.outcome)).toEqual([
      Option.some("dismissed"),
      Option.none(),
      Option.none(),
    ]);
  });

  it("resolvingAThreadWithNoPushDismissesWhatIsStillSentBack", () => {
    const findings: Array<R.Judged> = [
      { ...judged("f1", "a", "change"), sent_back: true },
      { ...judged("f2", "b", "change"), withdrawn: true, outcome: Option.some("wrong") },
      judged("f3", "c", "change"),
    ];
    const dismissed = R.dismissSentBack(findings);
    expect(dismissed.map((f) => f.outcome)).toEqual([
      Option.some("dismissed"),
      Option.some("wrong"),
      Option.none(),
    ]);
  });

  it("aSettledFindingReadsAsTheAgentWritesIt", () => {
    const read = (settled: unknown): R.Finding =>
      decodeFinding({
        kind: "other",
        title: "t",
        confidence: 90,
        lean: "fine",
        finding: "",
        settled,
      });
    expect(read("wrong").settled).toEqual(Option.some("wrong"));
    // Anything else is no outcome, never a review that cannot be read: only a person
    // dismisses.
    for (const other of ["dismissed", "", "Fixed!"]) {
      expect(read(other).settled, other).toEqual(Option.none());
    }
    expect(read(null).settled).toEqual(Option.none());
    expect(read(3).settled).toEqual(Option.none());
  });

  it("aDeepReviewHasAPanelVoteOnAnyChangeNothingItRanShows", () => {
    const deep: S.ReviewSettings = { ...S.DEFAULT_SETTINGS, depth: "deep" };
    let other: R.Finding = { ...finding("other", 90, "change"), evidence: Option.none() };
    expect(R.wantsVotes(other, "deep")).toBe(true);
    expect(R.route(deep, other)).toBe("cleared");
    other = {
      ...other,
      verified: Option.some(R.verdict(R.PANEL_FINDING, votes(["holds", "holds", "does_not_hold"]))),
    };
    expect(R.route(deep, other)).toBe("author");
    other = {
      ...other,
      verified: Option.some(
        R.verdict(R.PANEL_FINDING, votes(["holds", "does_not_hold", "abstained"])),
      ),
    };
    expect(R.route(deep, other)).toBe("cleared");
    // Its bar still holds: upheld, but under it, is a note.
    other = {
      ...other,
      confidence: 70,
      verified: Option.some(R.verdict(R.PANEL_FINDING, votes(["holds", "holds", "holds"]))),
    };
    expect(R.route(deep, other)).toBe("cleared");
  });

  it("reviewersFindingsMergeOnePerIssueInTheOrderFirstFound", () => {
    const a = [
      at("Retry never stops", "other", "src/retry.rs", 40, "change", 70),
      at("Token compared with ==", "security", "src/auth.rs", 12, "change", 80),
    ];
    const shown: R.Finding = {
      ...at("The retry loop has no cap", "other", "src/retry.rs", 42, "change", 60),
      evidence: Option.some({ ...R.EVIDENCE_DEFAULT, command: "cargo test retry" }),
    };
    const b = [
      // The same bug, two lines on, with evidence: that one speaks for it.
      shown,
      // The same line, another kind: another issue.
      at("Retry logs the token", "security", "src/retry.rs", 40, "change", 75),
    ];
    const c = [
      // A sound note in the same place as a bug: the bug is what matters there.
      at("Retry is sound", "other", "src/retry.rs", 41, "fine", 95),
      // Far enough away to be another issue.
      at("Backoff overflows", "other", "src/retry.rs", 90, "change", 85),
      at("Token compared with ==", "security", "src/auth.rs", 12, "change", 90),
    ];
    const merged = R.mergeReviews([a, b, c]);
    expect(merged.map((f) => f.title)).toEqual([
      "The retry loop has no cap",
      "Token compared with ==",
      "Retry logs the token",
      "Backoff overflows",
    ]);
    expect(merged[0]).toEqual(shown);
    // Of two alike, the surer one.
    expect(merged[1]?.confidence).toBe(90);
  });

  it("aBugFoundAtSeveralPlacesMergesWithOneFoundAtAnyOfThem", () => {
    const klass: R.Finding = {
      ...at("Unchecked unwrap", "other", "a.rs", 10, "change", 80),
      also_at: [{ file: "b.rs", line: Option.some(50), code: [] }],
    };
    const one = at("Panics on empty input", "other", "b.rs", 51, "change", 90);
    const merged = R.mergeReviews([[klass], [one]]);
    expect(merged.length).toBe(1);
    // The surer one stands for it, and keeps every place, so one fix settles them all.
    expect(merged[0]?.title).toBe("Panics on empty input");
    expect(merged[0]?.also_at.map(R.displayPlace)).toEqual(["a.rs:10"]);
  });

  it("aCapOnFindingsDropsNotesBeforeAnyChange", () => {
    const note = (i: number) => at(`sound ${i}`, "other", "a.rs", i * 10, "fine", 90);
    const findings = Array.from({ length: 25 }, (_, i) => note(i + 1));
    findings.push(at("Token leaks", "security", "b.rs", 1, "change", 80));
    findings.push(at("Old bug", "other", "c.rs", 1, "pre_existing", 80));
    const kept = R.mostFirst(findings, 25);
    expect(kept.length).toBe(25);
    // In the order found, without the last notes.
    expect(kept[0]?.title).toBe("sound 1");
    expect(kept[22]?.title).toBe("sound 23");
    expect(kept[23]?.title).toBe("Token leaks");
    expect(kept[24]?.title).toBe("Old bug");
    const few = [note(1), note(2)];
    expect(R.mostFirst(few, 25)).toEqual(few);
  });

  it("findingsAboutAWholeFileOrPrMergeOnlyWithTheSameTitle", () => {
    const whole = (title: string): R.Finding => ({ ...finding("other", 80, "change"), title });
    const file = (title: string): R.Finding => ({
      ...whole(title),
      file: Option.some("Cargo.toml"),
    });
    const merged = R.mergeReviews([
      [whole("No test covers the retry"), file("A crate is pinned to git")],
      [
        whole("No test covers the  retry."),
        whole("The PR does more than it says"),
        file("A crate is pinned to git"),
      ],
    ]);
    expect(merged.map((f) => f.title)).toEqual([
      "No test covers the retry",
      "A crate is pinned to git",
      "The PR does more than it says",
    ]);
    // A reviewer's own findings are as many issues as it says, however close.
    const one = [whole("Twice"), whole("Twice")];
    expect(R.mergeReviews([one])).toEqual(one);
    const near = (line: number) => at("x", "other", "a.rs", line, "change", 80);
    expect(R.mergeReviews([[near(1), near(2)], [near(3)]]).length).toBe(2);
  });

  // ---------------------------------------------------------------------------------------------
  // Not in the Rust suite: text handling where JavaScript differs from Rust, and the JSON forms.

  it("clipCountsCodePointsNotUtf16Units", () => {
    expect(R.clip("abc", 3)).toBe("abc");
    expect(R.clip("abcd", 3)).toBe("ab…");
    // Astral characters are one `char` each, two UTF-16 units.
    expect(R.clip("\u{1F41B}\u{1F41B}\u{1F41B}", 3)).toBe("\u{1F41B}\u{1F41B}\u{1F41B}");
    expect(R.clip("\u{1F41B}\u{1F41B}\u{1F41B}\u{1F41B}", 3)).toBe("\u{1F41B}\u{1F41B}…");
    // A combining mark is a `char` of its own: the cut may fall between it and its base.
    expect(R.clip("éé", 3)).toBe("é…");
    expect(R.clip("éé", 4)).toBe("éé");
    // Nothing fits in 0. On purpose not the Rust, whose `max - 1` underflows there.
    expect(R.clip("", 0)).toBe("");
    expect(R.clip("ab", 0)).toBe("");
    expect(R.clip("x".repeat(400), R.TITLE_CHARS)).toBe(`${"x".repeat(299)}…`);
  });

  it("threadTitleTrimsAsRustDoesAndFoldsDashes", () => {
    expect(R.threadTitle("  The --Lock-- Races\n")).toBe("the -lock- races");
    // Every run of dashes folds to one. On purpose not the Rust, which gave `a--b` here.
    expect(R.threadTitle("a---b")).toBe("a-b");
    expect(R.threadTitle("a ----> b")).toBe("a -> b");
    // U+0085 is Rust whitespace, U+FEFF is not; JavaScript's `trim` has them the other way.
    expect(R.threadTitle("\u0085Title\u0085")).toBe("title");
    expect(R.threadTitle("﻿Title")).toBe("﻿title");
    // Full Unicode lowering, final sigma included, as Rust's `to_lowercase`.
    expect(R.threadTitle("ΟΔΟΣ")).toBe("οδος");
    expect(R.threadTitle("\u{1F41B}".repeat(301))).toBe(`${"\u{1F41B}".repeat(299)}…`);
  });

  it("findingTitleReadsEitherMarkInOrder", () => {
    expect(R.findingTitle("<!-- mergeloop-finding: the lock races -->\nbody")).toEqual(
      Option.some("the lock races"),
    );
    expect(R.findingTitle("x <!-- mergepatrol-finding: old one --> y")).toEqual(
      Option.some("old one"),
    );
    // The last mark wins, of either kind.
    expect(
      R.findingTitle("<!-- mergepatrol-finding: old --> <!-- mergeloop-finding: new -->"),
    ).toEqual(Option.some("new"));
    expect(
      R.findingTitle("<!-- mergeloop-finding: new --> <!-- mergepatrol-finding: old -->"),
    ).toEqual(Option.some("old"));
    // A mark without its end, and no mark, are no title.
    expect(R.findingTitle("<!-- mergeloop-finding: open")).toEqual(Option.none());
    expect(R.findingTitle("plain")).toEqual(Option.none());
    expect(R.FINDING_MARKS).toEqual(["<!-- mergeloop-finding: ", "<!-- mergepatrol-finding: "]);
    expect(R.REPLY_MARKS).toEqual(["<!-- mergeloop-reply -->", "<!-- mergepatrol-reply -->"]);
  });

  it("aThreadQuotingAnotherFindingsMarkIsItsOwnFindings, unlike the Rust's first mark", () => {
    // Text the comment quotes, before its own mark, as a finding's body or title may carry it.
    const quoting =
      "See `// <!-- mergeloop-finding: sql injection -->` on line 4.\n\n<!-- mergeloop-finding: unused var -->";
    expect(R.findingTitle(quoting)).toEqual(Option.some("unused var"));
    const legacy = "<!-- mergeloop-finding: victim --> quoted\n\n<!-- mergepatrol-finding: own -->";
    expect(R.findingTitle(legacy)).toEqual(Option.some("own"));
  });

  it("aTitleWithAnArrowOfDashesReadsBackFromItsThread", () => {
    const title = "Retry loop ---> never ends";
    const comment = `<!-- mergeloop-finding: ${R.threadTitle(title)} -->\nbody`;
    expect(R.findingTitle(comment)).toEqual(Option.some(R.threadTitle(title)));
    expect(R.titled({ ...finding("other", 90, "change"), title }, title)).toBe(true);
  });

  it("titledFoldsCaseAsThreadTitleDoesAndTrimsRustWhitespace", () => {
    const f = { ...finding("other", 90, "change"), title: "Straße Ü" };
    expect(R.titled(f, " STRAßE Ü\u0085")).toBe(true);
    // Full Unicode lowering, as `threadTitle`. On purpose not the Rust, which folded ASCII only.
    expect(R.titled(f, "straße ü")).toBe(true);
    expect(R.threadTitle("Straße Ü")).toBe(R.threadTitle("straße ü"));
    // Lowering is not case folding: `SS` is still not `ß`.
    expect(R.titled(f, "STRASSE Ü")).toBe(false);
    expect(R.titled(f, "﻿Straße Ü")).toBe(false);
  });

  it("titleWordsSplitOnRustAlphanumerics", () => {
    const whole = (title: string): R.Finding => ({ ...finding("other", 80, "change"), title });
    const merges = (a: string, b: string) => R.mergeReviews([[whole(a)], [whole(b)]]).length === 1;
    // `é` and `²` are alphanumeric, unlike in `\w`; `_` is not, unlike in `\w`.
    expect(merges("Café x²", "café X²!")).toBe(true);
    expect(merges("Café", "Caf")).toBe(false);
    expect(merges("snake_case", "snake case")).toBe(true);
    expect(merges("Σ ΟΔΟΣ", "σ οδος")).toBe(true);
    // A combining mark is not alphanumeric: it splits the word.
    expect(merges("éx", "e x")).toBe(true);
  });

  it("issueUrlEncodesUtf8BytesAndFitsInBytes", () => {
    const repo = Option.getOrThrow(RepoName.parse("o/r"));
    const f: R.Finding = {
      ...finding("other", 90, "pre_existing"),
      title: "é\u{1F41B}~-._ +/?#",
      finding: "",
    };
    const url = Option.getOrThrow(R.issueUrl(f, repo, 1));
    expect(url).toContain("title=%C3%A9%F0%9F%90%9B~-._%20%2B%2F%3F%23&body=%0A%0AFound");
    // A long one keeps 80 `char`s of the title, each astral one 12 bytes encoded.
    const long = Option.getOrThrow(
      R.issueUrl({ ...f, title: "\u{1F41B}".repeat(81), finding: "x".repeat(2000) }, repo, 1),
    );
    expect(long).toContain(`title=${"%F0%9F%90%9B".repeat(80)}&body=Found`);
  });

  it("twoFindingsWithALineAndNoFileMergeByTitle", () => {
    // A line counts only with its file. On purpose not the Rust, which never merged these.
    const f = (id: string, line: number): R.Finding => ({
      ...finding("other", 90, "change"),
      id,
      title: "The lock races",
      line: Option.some(line),
    });
    expect(R.mergeReviews([[f("a", 10)], [f("b", 400)]]).length).toBe(1);
    // With files, lines far apart are still two issues.
    const placed = (id: string, line: number) => ({ ...f(id, line), file: Option.some("a.rs") });
    expect(R.mergeReviews([[placed("a", 10)], [placed("b", 400)]]).length).toBe(2);
  });

  it("aCapKeepsTiesInTheOrderFound", () => {
    const f = (title: string, lean: R.Lean) => ({ ...finding("other", 90, lean), title });
    const kept = R.mostFirst(
      [
        f("n1", "fine"),
        f("c1", "change"),
        f("n2", "fine"),
        f("p1", "pre_existing"),
        f("c2", "change"),
      ],
      3,
    );
    expect(kept.map((k) => k.title)).toEqual(["c1", "p1", "c2"]);
    expect(R.mostFirst([f("a", "fine")], 0)).toEqual([]);
  });

  it("linesFarApartByUnsignedDifferenceAreAnotherIssue", () => {
    const one = R.mergeReviews([
      [at("a", "other", "x.rs", 10, "change", 80)],
      [at("b", "other", "x.rs", 7, "change", 80)],
    ]);
    expect(one.length).toBe(1);
    const two = R.mergeReviews([
      [at("a", "other", "x.rs", 10, "change", 80)],
      [at("b", "other", "x.rs", 6, "change", 80)],
    ]);
    expect(two.length).toBe(2);
  });

  it("ranOutSaysWhichLimitOnWhatBudget", () => {
    const budget: R.Budget = {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      depth: "deep",
      timeout_secs: 601,
      max_turns: 40,
    };
    expect(R.displayRanOut({ limit: "time", budget })).toBe(
      "the review ran out of its 11 minutes, by claude-opus-5-5 at high effort and deep depth",
    );
    expect(R.displayRanOut({ limit: "time", budget: { ...budget, timeout_secs: 600 } })).toBe(
      "the review ran out of its 10 minutes, by claude-opus-5-5 at high effort and deep depth",
    );
    expect(R.displayRanOut({ limit: "turns", budget })).toBe(
      "the review went over its 40 turns, by claude-opus-5-5 at high effort and deep depth",
    );
    const json = `{"limit":"turns","budget":{"provider":"openai","model":"gpt-6.1-sol","effort":"medium","depth":"standard","timeout_secs":900,"max_turns":60}}`;
    expect(toJson(R.RanOut, fromJson(R.RanOut, json))).toBe(json);
    expect(() =>
      fromJson(R.RanOut, json.replace(`"max_turns":60`, `"max_turns":4294967296`)),
    ).toThrow();
    expect(() =>
      fromJson(R.RanOut, json.replace(`"timeout_secs":900`, `"timeout_secs":-1`)),
    ).toThrow();
  });

  it("aFindingRoundTripsSerdeJson", () => {
    const json = `{"id":"f1","kind":"other","title":"t","file":null,"line":null,"confidence":90,"lean":"change","finding":"","unsure":"","checked":[],"would_clear":"","suggestion":"","evidence":{"command":"cargo test","files":[],"patch":"","output":"","failed":true},"needs_human":false,"code":[],"related":[],"also_at":[]}`;
    const f = finding("other", 90, "change");
    expect(toJson(R.Finding, f)).toBe(json);
    expect(fromJson(R.Finding, json)).toEqual(f);
    // The least an agent writes: the rest defaults.
    const least = fromJson(
      R.Finding,
      `{"title":"t","confidence":0,"lean":"fine","finding":"","evidence":null,"verified":null}`,
    );
    expect(least).toEqual({
      ...finding("other", 0, "fine"),
      id: "",
      evidence: Option.none(),
    });
    // Rust's `u8` and `u32`, and the required fields.
    for (const bad of [
      `{"title":"t","confidence":256,"lean":"fine","finding":""}`,
      `{"title":"t","confidence":-1,"lean":"fine","finding":""}`,
      `{"title":"t","confidence":90,"lean":"fine","finding":"","line":4294967296}`,
      `{"title":"t","confidence":90,"lean":"maybe","finding":""}`,
      `{"title":"t","confidence":90,"lean":"fine"}`,
      `{"confidence":90,"lean":"fine","finding":""}`,
      `{"title":"t","confidence":90,"lean":"fine","finding":"","kind":"styling"}`,
    ]) {
      expect(() => fromJson(R.Finding, bad), bad).toThrow();
    }
  });

  it("aJudgedFindingRoundTripsSerdeJsonFlattened", () => {
    const json = `{"id":"f2","kind":"security","title":"Token compared with ==","file":"src/auth.rs","line":12,"confidence":85,"lean":"change","finding":"The token is compared with == and leaks its length in time.","unsure":"","checked":["every caller of check_token"],"would_clear":"","suggestion":"Compare with constant_time_eq.","evidence":{"command":"cargo test -p web token_timing","files":["crates/web/tests/token_timing.rs"],"patch":"diff --git a/x b/x","output":"test token_timing ... FAILED","failed":true},"needs_human":false,"verified":{"needed":2,"votes":[{"verdict":"holds","why":"It returns early."},{"verdict":"does_not_hold","why":""},{"verdict":"abstained","why":""}]},"settled":"fixed","code":[{"number":12,"kind":"added","text":"if token == expected {","hot":true},{"number":null,"kind":"removed","text":"if ct_eq(token, expected) {","hot":false},{"number":13,"kind":"context","text":"    return Ok(());","hot":false}],"related":[{"file":"src/lib.rs","line":3,"why":"The caller that passes the header.","code":[{"number":3,"kind":"context","text":"check_token(h)?;","hot":false}]}],"also_at":[{"file":"src/admin.rs","line":null,"code":[]},{"file":"src/api.rs","line":40,"code":[]}],"asked":false,"sent_back":true,"withdrawn":false,"threaded":true,"bar":60,"outcome":"fixed"}`;
    const j = fromJson(R.Judged, json);
    expect(j.finding.title).toBe("Token compared with ==");
    expect(j.finding.settled).toEqual(Option.some("fixed"));
    expect(j.finding.verified.pipe(Option.map(R.upheld))).toEqual(Option.some(false));
    expect(j.finding.code[1]?.number).toEqual(Option.none());
    expect(R.places(j.finding)).toEqual(["src/auth.rs:12", "src/admin.rs", "src/api.rs:40"]);
    expect(j.bar).toEqual(S.barFrom(60));
    expect(j.outcome).toEqual(Option.some("fixed"));
    expect(toJson(R.Judged, j)).toBe(json);
    // One stored before the later fields: they default, `None` is left out.
    const old = fromJson(
      R.Judged,
      `{"kind":"migrations","title":"t","confidence":90,"lean":"fine","finding":"","asked":true,"bar":"always_ask"}`,
    );
    expect(old.sent_back || old.withdrawn || old.threaded).toBe(false);
    expect(old.bar).toEqual(S.BAR_ALWAYS);
    expect(toJson(R.Judged, old)).toBe(
      `{"id":"","kind":"migrations","title":"t","file":null,"line":null,"confidence":90,"lean":"fine","finding":"","unsure":"","checked":[],"would_clear":"","suggestion":"","needs_human":false,"code":[],"related":[],"also_at":[],"asked":true,"sent_back":false,"withdrawn":false,"threaded":false,"bar":"always_ask"}`,
    );
    // A stray `settled` reads as none and is left out; `asked` and `bar` are required.
    const stray = fromJson(
      R.Judged,
      `{"title":"t","confidence":90,"lean":"fine","finding":"","settled":{"x":1},"asked":false,"bar":80}`,
    );
    expect(stray.finding.settled).toEqual(Option.none());
    expect(toJson(R.Judged, stray)).not.toContain("settled");
    expect(() =>
      fromJson(R.Judged, `{"title":"t","confidence":90,"lean":"fine","finding":"","bar":80}`),
    ).toThrow();
    expect(() =>
      fromJson(R.Judged, `{"title":"t","confidence":90,"lean":"fine","finding":"","asked":false}`),
    ).toThrow();
  });

  it("answersSentBackAndQuestionsRoundTripSerdeJson", () => {
    const fine = `{"call":"fine"}`;
    const change = `{"call":"change","note":"Use the helper."}`;
    expect(toJson(R.Answer, fromJson(R.Answer, fine))).toBe(fine);
    expect(toJson(R.Answer, fromJson(R.Answer, change))).toBe(change);
    expect(() => fromJson(R.Answer, `{"call":"change"}`)).toThrow();
    expect(() => fromJson(R.Answer, `{"call":"maybe"}`)).toThrow();

    const f = finding("other", 90, "change");
    const fJson = toJson(R.Finding, f);
    const answered = `{"finding":${fJson},"answer":${change},"by":"octocat"}`;
    expect(toJson(R.Answered, fromJson(R.Answered, answered))).toBe(answered);

    const sent = fromJson(R.SentBack, `{"finding":${fJson}}`);
    expect(sent).toEqual({ finding: f, reply: "", resolved: false });
    expect(toJson(R.SentBack, sent)).toBe(`{"finding":${fJson},"reply":"","resolved":false}`);

    const q = `{"id":"q1","finding":"f1","question":"Why?","by":"octocat"}`;
    const asked = fromJson(R.Question, q);
    expect(R.pending(asked)).toBe(true);
    expect(toJson(R.Question, asked)).toBe(q);
    const answeredQ = `{"id":"q1","finding":"f1","question":"Why?","by":"octocat","answer":"Because."}`;
    expect(R.pending(fromJson(R.Question, answeredQ))).toBe(false);
    expect(toJson(R.Question, fromJson(R.Question, answeredQ))).toBe(answeredQ);
    const failed = fromJson(
      R.Question,
      `{"id":"q1","finding":"f1","question":"Why?","by":"o","answer":null,"error":"broke"}`,
    );
    expect(R.pending(failed)).toBe(false);
    expect(toJson(R.Question, failed)).toBe(
      `{"id":"q1","finding":"f1","question":"Why?","by":"o","error":"broke"}`,
    );
  });

  it("evidenceVotesAndCodeLinesReadAsSerdeDoes", () => {
    // `command` has no serde default, though `Evidence` derives `Default`.
    expect(() => fromJson(R.Evidence, `{}`)).toThrow();
    expect(fromJson(R.Evidence, `{"command":"x"}`)).toEqual({
      ...R.EVIDENCE_DEFAULT,
      command: "x",
    });
    expect(fromJson(R.Vote, `{"verdict":"abstained"}`)).toEqual({ verdict: "abstained", why: "" });
    // A missing `Option` reads as none even without `default`.
    expect(fromJson(R.CodeLine, `{"kind":"added","text":"x"}`)).toEqual({
      number: Option.none(),
      kind: "added",
      text: "x",
      hot: false,
    });
    expect(() => fromJson(R.CodeLine, `{"kind":"moved","text":"x"}`)).toThrow();
    expect(() => fromJson(R.Related, `{"file":"a.rs"}`)).toThrow();
    expect(toJson(R.Related, fromJson(R.Related, `{"file":"a.rs","why":"w"}`))).toBe(
      `{"file":"a.rs","line":null,"why":"w","code":[]}`,
    );
    expect(toJson(R.Verification, R.verdict(R.PANEL_FINDING, votes(["holds"])))).toBe(
      `{"needed":2,"votes":[{"verdict":"holds","why":"w"}]}`,
    );
  });
});

describe("capEvidence", () => {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  const evidence = (overrides: Partial<R.Evidence>): R.Evidence => ({
    ...R.EVIDENCE_DEFAULT,
    command: "cargo test",
    ...overrides,
  });

  it("leavesEvidenceWithinTheLimitsAsItIs", () => {
    const e = evidence({
      output: "o".repeat(R.EVIDENCE_OUTPUT_MAX_BYTES),
      patch: "p".repeat(R.EVIDENCE_PATCH_MAX_BYTES),
    });
    expect(R.capEvidence(e)).toBe(e);
    // Never cut: the JSON is what it was before evidence could be cut.
    const json = `{"command":"cargo test","files":["a.rs"],"patch":"+x\\n","output":"boom","failed":true}`;
    expect(toJson(R.Evidence, R.capEvidence(fromJson(R.Evidence, json)))).toBe(json);
    expect(fromJson(R.Evidence, json).truncated).toEqual(Option.none());
  });

  it("keepsTheEndOfTheOutputBetweenCharacters", () => {
    // 4-byte characters, so the limit falls inside one: it is dropped whole.
    const output = `start${"😀".repeat(R.EVIDENCE_OUTPUT_MAX_BYTES / 4)}end`;
    const cut = R.capEvidence(evidence({ output }));
    expect(cut.output.endsWith("end")).toBe(true);
    expect(cut.output.startsWith("start")).toBe(false);
    expect(bytes(cut.output)).toBeLessThanOrEqual(R.EVIDENCE_OUTPUT_MAX_BYTES);
    expect(bytes(cut.output)).toBeGreaterThan(R.EVIDENCE_OUTPUT_MAX_BYTES - 4);
    expect(cut.output.includes("�")).toBe(false);
    expect(cut.truncated).toEqual(Option.some(["output"]));
  });

  it("keepsTheStartOfThePatchToALine", () => {
    const line = `+${"x".repeat(99)}\n`;
    const patch = line.repeat(R.EVIDENCE_PATCH_MAX_BYTES / 100 + 10);
    const cut = R.capEvidence(evidence({ patch }));
    expect(patch.startsWith(cut.patch)).toBe(true);
    expect(cut.patch.endsWith("\n")).toBe(true);
    expect(bytes(cut.patch)).toBeLessThanOrEqual(R.EVIDENCE_PATCH_MAX_BYTES);
    expect(bytes(cut.patch)).toBeGreaterThan(R.EVIDENCE_PATCH_MAX_BYTES - 100);
    expect(cut.truncated).toEqual(Option.some(["patch"]));
    // One line longer than the limit is cut between characters.
    const long = R.capEvidence(evidence({ patch: "é".repeat(R.EVIDENCE_PATCH_MAX_BYTES) }));
    expect(bytes(long.patch)).toBe(R.EVIDENCE_PATCH_MAX_BYTES);
  });

  it("namesWhatWasCutInOrderAndOnce", () => {
    const both = R.capEvidence(
      evidence({
        output: "o".repeat(R.EVIDENCE_OUTPUT_MAX_BYTES + 1),
        patch: "p".repeat(R.EVIDENCE_PATCH_MAX_BYTES + 1),
      }),
    );
    expect(both.truncated).toEqual(Option.some(["output", "patch"]));
    // Capping again cuts nothing more and keeps the record of what was.
    expect(R.capEvidence(both)).toBe(both);
    const json = toJson(R.Evidence, both);
    expect(json.endsWith(`"failed":false,"truncated":["output","patch"]}`)).toBe(true);
    expect(fromJson(R.Evidence, json)).toEqual(both);
    // A patch cut earlier, and an output cut now: both named.
    const later = R.capEvidence({
      ...both,
      output: "o".repeat(R.EVIDENCE_OUTPUT_MAX_BYTES + 1),
      truncated: Option.some(["patch"]),
    });
    expect(later.truncated).toEqual(Option.some(["output", "patch"]));
    expect(() => fromJson(R.Evidence, `{"command":"x","truncated":["files"]}`)).toThrow();
  });
});

describe("capEvidenceSizes", () => {
  it("countsALoneSurrogateAsTheReplacementCharacterItIsWrittenAs", () => {
    const lone = "\uDC00".repeat(R.EVIDENCE_OUTPUT_MAX_BYTES / 3 + 1);
    const cut = R.capEvidence({ ...R.EVIDENCE_DEFAULT, command: "x", output: lone });
    expect(new TextEncoder().encode(cut.output).length).toBeLessThanOrEqual(
      R.EVIDENCE_OUTPUT_MAX_BYTES,
    );
    expect(cut.truncated).toEqual(Option.some(["output"]));
  });
});
