// Ported from the workspace and repo tests of `Store` in `crates/store/src/lib.rs`, and tests of
// repositories keyed by id.
import { describe, expect, it } from "@effect/vitest";
import { Lane, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { History } from "../src/History.ts";
import { Projection } from "../src/Projection.ts";
import {
  type AgentTask,
  isOn,
  type RepoState,
  type Workspace,
  Workspaces,
} from "../src/Workspaces.ts";
import { exit, name } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const on = (states: ReadonlyArray<RepoState>) =>
  states.map((s) => [s.installationId, s.repo.toString(), isOn(s)]);

const a = { repoId: 1, name: name("o/a") };
const b = { repoId: 2, name: name("o/b") };

describe("Workspaces", () => {
  it.effect("aRowThatNamesNoRepoDoesNotHideTheOthers", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setEnabled(9, a, Option.some(true), T0);
      // As `PUT /api/w/9/repos/o%2Fx/y` stored it.
      const bad = { repoId: 3, name: new RepoName({ owner: "o/x", name: "y" }) };
      yield* w.setEnabled(9, bad, Option.some(true), T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).map((s) =>
          s.repo.toString(),
        ),
      ).toEqual(["o/a"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepoIsOnWithTheConfigFileUnlessOverridden", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.replaceHasConfig(9, [a, b], T0);
      yield* w.setEnabled(9, b, Option.some(false), T0);
      // The same repo name under another installation is its own row: another repo there.
      yield* w.setEnabled(10, { repoId: 11, name: name("o/a") }, Option.some(true), T0);
      expect(on(yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows))).toEqual([
        [9, "o/a", true],
        [9, "o/b", false],
        [10, "o/a", true],
      ]);

      // `a` lost its file; `b` follows its file again.
      yield* w.replaceHasConfig(9, [b], T0);
      yield* w.setEnabled(9, b, Option.none(), T0);
      yield* w.setConfigError(9, b.repoId, Option.some("bad"));
      const states = yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows);
      expect(on(states)).toEqual([
        [9, "o/a", false],
        [9, "o/b", true],
        [10, "o/a", true],
      ]);
      expect(states[1]?.configError).toEqual(Option.some("bad"));
      expect(yield* w.repoState(9, b.repoId)).toEqual(Option.some(states[1]));
      expect(yield* w.repoState(9, 99)).toEqual(Option.none());
      // Another installation's repo is not this one's.
      expect(yield* w.repoState(10, b.repoId)).toEqual(Option.none());
      yield* w.setConfigError(9, b.repoId, Option.none());
      expect(Option.map(yield* w.repoState(9, b.repoId), (s) => s.configError)).toEqual(
        Option.some(Option.none()),
      );
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theQueueKeepsWhatItReadOfARepo", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(9, a, true, T0);
      const read = Option.getOrThrow(yield* w.repoState(9, a.repoId));
      expect([read.private, read.agent]).toEqual([Option.none(), []]);
      const agent: ReadonlyArray<AgentTask> = [
        { task: "rebase", provider: "anthropic" },
        { task: "review", provider: "openai" },
      ];
      yield* w.setRepoRead(9, a.repoId, true, agent);
      const again = Option.getOrThrow(yield* w.repoState(9, a.repoId));
      expect([again.private, again.agent]).toEqual([Option.some(true), agent]);
      expect((yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows))[0]?.agent).toEqual(
        agent,
      );
      // One a newer MergeLoop wrote reads as none, rather than stopping every queue.
      yield* exec("UPDATE repos SET agent = ?", '[{"task":"dance","provider":"anthropic"}]');
      expect(Option.map(yield* w.repoState(9, a.repoId), (s) => s.agent)).toEqual(Option.some([]));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("workspacesUpsertAndFilter", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const ws = (installationId: number, account: string): Workspace => ({
        installationId,
        account,
        accountType: "Organization",
        avatarUrl: "",
      });
      yield* w.saveWorkspaces([ws(1, "acme"), ws(2, "beta")], T0);
      yield* w.saveWorkspaces([ws(1, "acme-renamed")], T0 + 1);
      expect(yield* w.workspaces([1])).toEqual([ws(1, "acme-renamed")]);
      expect(yield* w.workspaces([3])).toEqual([]);
      expect((yield* w.workspaces([2, 1])).map((x) => x.account)).toEqual(["acme-renamed", "beta"]);
      // By account, ASCII case ignored, as Postgres's `lower`.
      yield* w.saveWorkspaces([ws(3, "Zeta"), ws(4, "alpha")], T0);
      expect((yield* w.workspaces([3, 4])).map((x) => x.account)).toEqual(["alpha", "Zeta"]);
    }).pipe(Effect.provide(Services)),
  );

  // `a_renamed_repo_keeps_its_queue_and_history`, by id: a rename moves no row.
  it.effect("aRenamedRepoKeepsItsQueueAndHistory", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const history = yield* History;
      const old = { repoId: 7, name: name("o/old") };
      yield* w.setEnabled(1, old, Option.some(false), T0);
      // Another workspace's repo of that name is not this one.
      yield* w.setEnabled(2, { repoId: 8, name: name("o/old") }, Option.some(true), T0);
      yield* (yield* Projection).apply([
        exit(7, 1, 7, "merged", { detail: "s", enqueuedAt: T0 - 1, at: T0 }),
        {
          _tag: "Lane",
          at: T0,
          installationId: 1,
          repoId: 7,
          trunk: "main",
          lane: Option.some(Lane.emptyLane),
          version: 1,
        },
      ]);

      yield* w.rename(1, { repoId: 7, name: name("o/new") }, T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).map((s) => [
          s.installationId,
          s.repo.toString(),
          s.enabled,
        ]),
      ).toEqual([
        [1, "o/new", Option.some(false)],
        [2, "o/old", Option.some(true)],
      ]);
      const exits = yield* history.exits(
        {
          installationId: 1,
          slice: { repoId: Option.some(7), within: Option.none(), author: Option.none() },
          outcomes: [],
          days: Option.none(),
          before: Option.none(),
          limit: 10,
          pr: Option.none(),
        },
        T0,
      );
      expect(exits.map((e) => [e.pr, e.repo])).toEqual([[7, "o/new"]]);
      expect(
        (yield* Effect.map(history.lanes(1, 5, Option.none()), (p) => p.rows)).map((l) => [
          l.repo,
          l.trunk,
        ]),
      ).toEqual([["o/new", "main"]]);
      expect(yield* w.repoId(1, name("o/new"))).toEqual(Option.some(7));
      expect(yield* w.repoId(1, name("o/old"))).toEqual(Option.none());
      // Doing it again does nothing.
      yield* w.rename(1, { repoId: 7, name: name("o/new") }, T0);
      expect((yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).length).toBe(2);
    }).pipe(Effect.provide(Services)),
  );

  // New with ids.

  it.effect("aWebhookFindsTheRepoByInstallationAndName", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, a, true, T0);
      expect(yield* w.repoId(1, name("o/a"))).toEqual(Option.some(1));
      expect(yield* w.repoId(2, name("o/a"))).toEqual(Option.none());
      // Exactly: GitHub's names are case-insensitive, but the store keeps them as told.
      expect(yield* w.repoId(1, name("O/A"))).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aNameTakenOverByAnotherRepoMovesToIt", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      // `o/a` was deleted, and a new repo of that name made: another id.
      yield* w.setEnabled(1, a, Option.some(true), T0);
      yield* w.setHasConfig(1, { repoId: 50, name: name("o/a") }, true, T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).map((s) => [
          s.repoId,
          s.repo.toString(),
          s.enabled,
        ]),
      ).toEqual([[50, "o/a", Option.none()]]);
      // A rename onto a name another row holds takes it too.
      yield* w.setHasConfig(1, b, true, T0);
      yield* w.rename(1, { repoId: 2, name: name("o/a") }, T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).map((s) => [
          s.repoId,
          s.repo.toString(),
        ]),
      ).toEqual([[2, "o/a"]]);
      // And `replaceHasConfig` as well.
      yield* w.replaceHasConfig(1, [{ repoId: 60, name: name("o/a") }], T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).map((s) => [
          s.repoId,
          s.hasConfig,
        ]),
      ).toEqual([[60, true]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aTransferredRepoStartsOverInItsNewInstallation", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setEnabled(1, a, Option.some(false), T0);
      yield* w.setConfigError(1, a.repoId, Option.some("bad"));
      yield* w.setHasConfig(2, { repoId: 1, name: name("p/a") }, true, T0);
      const states = yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows);
      expect(
        states.map((s) => [
          s.installationId,
          s.repo.toString(),
          s.enabled,
          s.hasConfig,
          s.configError,
        ]),
      ).toEqual([[2, "p/a", Option.none(), true, Option.none()]]);
      // In its own installation, a write keeps what it does not set.
      yield* w.setEnabled(2, { repoId: 1, name: name("p/a") }, Option.some(true), T0);
      expect(Option.map(yield* w.repoState(2, 1), (s) => s.hasConfig)).toEqual(Option.some(true));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("replaceHasConfigTakesMoreReposThanAStatementHasParameters", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const many = Array.from({ length: 250 }, (_, i) => ({
        repoId: i + 1,
        name: name(`o/r${i + 1}`),
      }));
      yield* w.replaceHasConfig(1, many, T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).filter((s) => s.hasConfig)
          .length,
      ).toBe(250);
      yield* w.replaceHasConfig(1, many.slice(0, 10), T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).filter((s) => s.hasConfig)
          .length,
      ).toBe(10);
      yield* w.replaceHasConfig(1, [], T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).filter((s) => s.hasConfig)
          .length,
      ).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("renamesAmongTheReposKeepEveryRepositorysSettings", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const c = { repoId: 3, name: name("o/c") };
      yield* w.replaceHasConfig(1, [a, b, c], T0);
      yield* w.setEnabled(1, b, Option.some(false), T0);
      yield* w.setConfigError(1, b.repoId, Option.some("bad"));
      yield* w.setRepoRead(1, b.repoId, true, [{ task: "fix", provider: "anthropic" }]);
      const kept = (s: RepoState) => [
        s.repoId,
        s.repo.toString(),
        s.enabled,
        s.configError,
        s.private,
      ];
      // A chain, `o/b` to `o/d` while `o/a` takes `o/b`, and a swap of `o/c` and `o/d`'s target.
      yield* w.replaceHasConfig(
        1,
        [
          { repoId: 1, name: name("o/b") },
          { repoId: 2, name: name("o/c") },
          { repoId: 3, name: name("o/a") },
        ],
        T0,
      );
      expect(
        (yield* Effect.map(w.reposOf(1, 1000, Option.none()), (p) => p.rows)).map(kept),
      ).toEqual([
        [3, "o/a", Option.none(), Option.none(), Option.none()],
        [1, "o/b", Option.none(), Option.none(), Option.none()],
        [2, "o/c", Option.some(false), Option.some("bad"), Option.some(true)],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRenameOfAnUnknownIdChangesNothing", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setEnabled(1, a, Option.some(false), T0);
      yield* w.rename(1, { repoId: 99, name: name("o/a") }, T0);
      yield* w.rename(2, { repoId: 1, name: name("o/z") }, T0);
      expect(
        (yield* Effect.map(w.repos(1000, Option.none()), (p) => p.rows)).map((s) => [
          s.repoId,
          s.repo.toString(),
          s.enabled,
        ]),
      ).toEqual([[1, "o/a", Option.some(false)]]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("reposOfReadsOneInstallation", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, a, true, T0);
      yield* w.setHasConfig(2, b, true, T0);
      expect(
        (yield* Effect.map(w.reposOf(1, 1000, Option.none()), (p) => p.rows)).map((s) => s.repoId),
      ).toEqual([1]);
      expect((yield* Effect.map(w.reposOf(3, 1000, Option.none()), (p) => p.rows)).length).toBe(0);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aForgottenRepoIsOffAndItsNameFree", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, a, true, T0);
      yield* w.forget(1, a.repoId, T0);
      expect(yield* w.repoState(1, a.repoId)).toEqual(Option.none());
      expect(yield* w.repoId(1, name("o/a"))).toEqual(Option.none());
      yield* w.setHasConfig(1, { repoId: 5, name: name("o/a") }, true, T0);
      expect(yield* w.repoId(1, name("o/a"))).toEqual(Option.some(5));
      // A former repository stays a row: its history keeps its name.
      const [row] = yield* exec("SELECT name, gone_at FROM repos WHERE repo_id = 1");
      expect({ ...row }).toEqual({ name: "o/a", gone_at: T0 });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aGoneRepoTakesNoWriteThatWouldResurface", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, a, true, T0);
      yield* w.forget(1, a.repoId, T0);
      yield* w.setConfigError(1, a.repoId, Option.some("stale"));
      yield* w.setRepoRead(1, a.repoId, true, [{ task: "fix", provider: "anthropic" }]);
      // Back: none of it.
      yield* w.setHasConfig(1, a, true, T0 + 1);
      const s = Option.getOrThrow(yield* w.repoState(1, a.repoId));
      expect([s.configError, s.private, s.agent]).toEqual([Option.none(), Option.none(), []]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anOwnerNameThatStartsLikeThePlaceholderIsJustAName", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const tilde = { repoId: 1, name: new RepoName({ owner: "~x", name: "y" }) };
      const tildeId = { repoId: 5, name: new RepoName({ owner: "~3", name: "z" }) };
      yield* w.replaceHasConfig(1, [tilde, tildeId, b], T0);
      // `~x/y` loses its file; `o/b` is renamed: every later write still goes through.
      yield* w.replaceHasConfig(
        1,
        [tildeId, { repoId: 3, name: name("o/c") }, { ...b, repoId: 4 }],
        T0,
      );
      yield* w.replaceHasConfig(1, [{ repoId: 3, name: name("~3/z") }], T0);
      expect(
        (yield* Effect.map(w.reposOf(1, 1000, Option.none()), (p) => p.rows)).map((r) => [
          r.repoId,
          r.repo.toString(),
          r.hasConfig,
        ]),
      ).toEqual([
        [4, "o/b", false],
        [3, "~3/z", true],
        [1, "~x/y", false],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aListWithAnIdOrANameTwiceIsRefusedWholeAndChangesNothing", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, { repoId: 3, name: name("o/z") }, true, T0);
      for (const list of [
        [a, { repoId: 1, name: name("o/z") }],
        [a, { repoId: 2, name: name("o/a") }],
      ]) {
        const e = yield* Effect.flip(w.replaceHasConfig(1, list, T0));
        expect(e.message).toContain("given twice");
      }
      expect(
        (yield* Effect.map(w.reposOf(1, 1000, Option.none()), (p) => p.rows)).map((r) => r.repoId),
      ).toEqual([3]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect(
    "twentyThousandReposRenamedInOneAtomicBatch",
    () =>
      Effect.gen(function* () {
        const w = yield* Workspaces;
        // Long names: the list passes one bound value, so it goes in chunks.
        const long = "r".repeat(90);
        const N = 20_000;
        const nameAt = (i: number) => name(`owner-${i % 7}/${long}-${i % N}`);
        const list = (shift: number) =>
          Array.from({ length: N }, (_, i) => ({ repoId: i + 1, name: nameAt(i + shift) }));
        yield* w.replaceHasConfig(1, list(0), T0);
        yield* w.setEnabled(1, { repoId: 5, name: nameAt(4) }, Option.some(false), T0);
        const start = performance.now();
        // Every name moves: each repo takes the next one's name.
        yield* w.replaceHasConfig(1, list(1), T0 + 1);
        const ms = performance.now() - start;
        expect(ms).toBeLessThan(10_000);
        process.stderr.write(`\n20,000 repos renamed in ${ms.toFixed(0)} ms`);
        const s = Option.getOrThrow(yield* w.repoState(1, 5));
        expect([s.repo.toString(), s.enabled]).toEqual([nameAt(5).toString(), Option.some(false)]);
        const [n] = yield* exec("SELECT count(*) AS n FROM repos WHERE gone_at IS NULL");
        expect(n?.n).toBe(20_000);
        expect(yield* exec("SELECT * FROM repo_moves")).toEqual([]);
      }).pipe(Effect.provide(Services)),
    60_000,
  );
});
