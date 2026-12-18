// A repo's config file and agent skill, read from GitHub and changed by a PR: `repo_config`,
// `propose_repo_config`, `repo_skill_view`, `update_repo_skill` and `update_repo` of
// `crates/web/src/api.rs`, with `queue`, `dequeue` and `queue_update`, which label the PR.
//
// Tokens, as the Rust's: every read, and the branch, commit and PR a proposal makes, as the App's
// installation; a PR's labels as the caller (`caller.github_token`). Before the installation's
// first write for a caller, GitHub is asked whether the caller may push (`mayPushNow`): the Rust
// does not ask, so a reader could have MergeLoop push for them.
//
// MergeLoop's own: a branch, `mergeloop/config` or `mergeloop/skill`, is MergeLoop's as read when
// every open PR from it is the App's bot's and its head, if any, a commit GitHub verified as the
// bot's that MergeLoop recorded (`Pushes`) pushing to that very branch (`RepoFiles.ownership`).
// That one decision comes before every write to the branch, a PR from it or the PR's labels, and
// is checked again around the label. A view names MergeLoop's PR only while no other is open from
// its branch; a route that would write to another's, label it too, answers 409 first, nothing
// written. Nothing written is text read back from GitHub: a commit's message is its PR's title.
//
// Known gaps, each an expected failure until a repo's writes go one at a time, through its
// Durable Object (`ownership.test.ts`, `guards.test.ts`, "TODO (one writer a repo)"):
// - A person opens a PR from MergeLoop's branch after the read and before the push: opening a PR
//   moves no ref, so the push lands under it.
// - Two proposals: A pushes, B pushes on A's commit and writes the PR, then A's held PR write
//   lands: the PR describes A's content over B's. No repair is made, by design.
// - A loser's label check after finds the branch moved and takes its label off: the winner's too,
//   as GitHub has one label a PR, no compare-and-swap.
// - A branch MergeLoop pushed before `Pushes` existed is not its own once: the first proposal
//   after the migration answers 409 until a person deletes the branch. A repo renamed orphans its
//   record the same way.
//
// Known gap until `Pushes` is keyed by GitHub's id, not the name (`ownership.test.ts`, "TODO
// (ledger by id)"): a name reused by another repository whose branch holds a commit MergeLoop
// recorded for the former one (a mirror of it) is read as MergeLoop's. The push still needs the
// installation to hold the repository, and the caller to push to it, as GitHub says now.
//
// Each write route, its calls in order, and what a cut after each leaves (the Worker may stop
// between any two). G is a request to GitHub as the installation, U one as the caller, D a store
// call.
//
// `propose_repo_config`: the config file (G), the defaults (D), without a file the skill dirs
// (G); the open PRs (G), MergeLoop's PR's file (G); may the caller push (U); if MergeLoop's PR
// loses comments and the default branch parses, its stack counted (G, G), at most
// `MAX_RELABELED`, and its labels off (U, 2 a layer); the proposal (`proposeFile`: the open PRs
// and the branch read, the blobs, tree and commit, the branch created or moved from the head
// read, the branch read before and after the PR's write); whether the repo queues (D, 2); the
// labels the file sets (G, D), the branch read (G), the label on (U), the branch read again (G),
// and if it moved, the label off (U).
// A cut before the push leaves GitHub as it was, but labels taken off, which the next attempt
// takes off again: the PR waits for a human, as the Rust means. Cut after the push and before
// the PR, the branch has the bot's verified commit and no PR shows it; the next attempt reads it
// as MergeLoop's, moves it from that head and opens the PR. Cut after the PR, before its label,
// it is open, unqueued; the next attempt pushes the same file again, from the head it reads, and
// queues it. Cut between the label and the check after it, the label stays on this request's
// content. Nothing is stored.
//
// `update_repo_skill`: the skill's objects and open PRs (G); may the caller push (U); the
// proposal; whether the repo queues (D, 2); the label as above. Cuts as above.
//
// `update_repo`: the repo's state (D, 2); the config file (G); the defaults (D); the open PRs
// (G) and MergeLoop's PR's file (G); for a rewrite, may the caller push and the proposal; the
// settings PR's label; then the skill as `update_repo_skill` without its checks. A cut anywhere
// leaves a PR open or not, labeled or not; the next attempt finds the open PR with the update
// (`queue`) and pushes nothing, or pushes the same again from the head it reads, and labels it:
// it opens no second PR.
//
// The most each sends, past the caller's checks (auth's, which `common.ts` runs), before the
// transport's retries, and the most store calls it makes (`Settings`, `Workspaces`; and where the
// App is self-hosted, one vault read of it):
//
//   route                 GitHub                                store
//   `repo_config`         5                                     1
//   `propose_repo_config` 40; taking a stack out of the queue,  4
//                         38 and 2 a layer, at most 10 layers
//                         (`MAX_RELABELED`): 58
//   `repo_skill`          3                                     0
//   `update_repo_skill`   38                                    3
//   `update_repo`         67                                    5
//
// Each runs within a budget of twice that (`BUDGETS`), room for retries: the request past it is
// not sent, and the route fails, 500. A stack past `MAX_RELABELED` is refused before any of its
// labels comes off, so a budget is never spent half-way through one.
import type { OutOfRange } from "@mergeloop/api";
import { type ApiError, Conflict, Unprocessable } from "@mergeloop/api/errors";
import type { ApiViews } from "@mergeloop/api/routes";
import { CurrentCaller } from "@mergeloop/auth";
import { type PrNumber, Provider, RepoConfig, RepoName } from "@mergeloop/core";
import { type Files, LedgerFailed, RequestCount, User } from "@mergeloop/github";
import { isOn, type Pushes, type Settings, type Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { authError, internal, repo, workspace } from "./common.ts";
import {
  asUser,
  type GitHubAccessShape,
  githubFailed,
  type Installation,
  mayPushNow,
  onGitHub,
  type QueueWake,
} from "./repoGitHub.ts";
import {
  CONFIG_BRANCH,
  configPr,
  configUpdate,
  dequeuesFirst,
  LEGACY_SKILL_NAME,
  LOSES_COMMENTS,
  NOT_QUEUING,
  outOfBounds,
  providerView,
  REWRITE_TITLE,
  rewriteBody,
  SKILL,
  SKILL_BRANCH,
  SKILL_DIRS,
  SKILL_LOOKUPS,
  SKILL_NAME,
  SKILL_TITLE,
  settingsOf,
  settingsView,
  skillBody,
  skillCopy,
  skillFile,
  skillLookups,
  skillPlan,
} from "./repoPlan.ts";

type UpdatePullView = ApiViews.UpdatePullView;
type SkillView = ApiViews.SkillView;

/** The most requests to GitHub each route sends past the caller's checks, retries included. */
export const BUDGETS = {
  repoConfig: 2 * 5,
  proposeRepoConfig: 2 * 58,
  repoSkill: 2 * 3,
  updateRepoSkill: 2 * 38,
  updateRepo: 2 * 67,
} as const;

export interface RepoDeps {
  readonly access: GitHubAccessShape;
  readonly settings: Context.Service.Shape<typeof Settings>;
  readonly workspaces: Context.Service.Shape<typeof Workspaces>;
  readonly instance: RepoConfig.RepoSettings;
  readonly wake: Context.Service.Shape<typeof QueueWake>;
  readonly pushes: Context.Service.Shape<typeof Pushes>;
}

const storeFailed = internal("the store");

/** At most `limit` requests to GitHub, counted from here: the request past it is not sent. */
export const withBudget =
  (limit: number) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => Effect.provideService(self, RequestCount, { count: 0, limit }));

/** The repo a route's path names, once `repo` has checked it is one. */
export const repoOf = (owner: string, name: string): RepoName =>
  Option.getOrThrow(RepoName.parse(`${owner}/${name}`));

/** `caller.github_token`: the caller's own, to act as them. */
export const githubToken: Effect.Effect<
  Redacted.Redacted<string>,
  ApiError,
  CurrentCaller
> = Effect.flatMap(CurrentCaller, (c) => Effect.catch(c.githubToken, authError));

/** `inherited`: what the workspace's repos follow where their config files say nothing. */
const inherited = (d: Pick<RepoDeps, "settings" | "instance">, id: number) =>
  d.settings.inherited(id, d.instance).pipe(Effect.mapError(storeFailed));

/**
 * The id of the repo GitHub names to the caller at `name` (`caller.repoIdIn`), after `repo`: the
 * repo a route is about. Our rows are read by it, never by the name, which another repo may have
 * held.
 */
const seenId = (id: number, name: RepoName) =>
  Effect.flatMap(CurrentCaller, (c) => Effect.catch(c.repoIdIn(id, name), authError));

/** `repo_state`, of the repo GitHub names to the caller: `None` for one with no live row of ours. */
export const repoState = (d: RepoDeps, id: number, repoId: number) =>
  d.workspaces.repoState(id, repoId).pipe(Effect.mapError(storeFailed));

/** `repo_queues`: whether the repo's queue runs. */
const repoQueues = (d: RepoDeps, id: number, repoId: number) =>
  Effect.map(repoState(d, id, repoId), Option.exists(isOn));

/** `reason`: an error as a user reads it in an outcome; an internal one logged, said as `fallback`. */
const reason = (e: ApiError, fallback: string): Effect.Effect<string> =>
  e._tag === "Internal"
    ? Effect.as(Effect.logError(fallback).pipe(Effect.annotateLogs({ error: e.message })), fallback)
    : Effect.succeed(e.message);

const pullRequestRef = (p: Files.PullRef): ApiViews.PullRequestRef => ({
  number: p.number,
  url: p.url,
});

const held = (
  file: ApiViews.UpdatedFileView,
  pull_request: ApiViews.PullRequestRef,
  note: string,
): UpdatePullView => ({ file, pull_request, queued: false, note });

/** What MergeLoop recorded of its own pushes to `name`'s branches, as `RepoFiles` reads it. */
const ledgerFor = (d: RepoDeps, id: number, name: RepoName): Files.Ledger => {
  const failed = (e: { readonly message?: string }) =>
    new LedgerFailed({ reason: `the store: ${e.message ?? "failed"}` });
  return {
    made: (branch, sha) => Effect.mapError(d.pushes.made(id, name, branch, sha), failed),
    record: (branch, sha) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.mapError(d.pushes.record(id, name, branch, sha, now), failed),
      ),
  };
};

/**
 * Whether `branch` is MergeLoop's as read now (`RepoFiles.ownership`): every write to it, to a PR
 * from it, or to a PR's labels goes through this first. Not MergeLoop's is 409.
 */
const ownership = (d: RepoDeps, i: Installation, name: RepoName, branch: string) =>
  onGitHub(i.files.ownership(name, branch, ledgerFor(d, i.id, name)));

/** MergeLoop's open PR into `base`, among PRs all MergeLoop's. */
const into = (prs: ReadonlyArray<Files.OpenPull>, base: string) =>
  Option.fromNullishOr(prs.find((p) => p.base === base));

/**
 * The most PRs of a stack a request relabels: taking them out of the queue (2 label writes each),
 * or taking their priority off (1 each). A stack past it is refused, 409, before any label is
 * touched, so no request leaves a stack relabeled part-way for want of room.
 */
export const MAX_RELABELED = 10;

/**
 * A branch as a request last saw it: its head then, and the base its PR merges into. A label goes
 * on only while the branch is still MergeLoop's at that head, and the PR still open into that base.
 */
interface Seen {
  readonly branch: string;
  readonly sha: string;
  readonly base: string;
}

const changedSince = (branch: string) =>
  new Conflict({
    message: `\`${branch}\` changed after this request wrote or read it: another proposal won, and this one queues nothing.`,
  });

/** `repo_labels`: the queue labels the config file sets, over the workspace's defaults. */
export const repoLabels = (
  d: Pick<RepoDeps, "settings" | "instance">,
  i: Installation,
  name: RepoName,
) =>
  Effect.gen(function* () {
    const config = yield* onGitHub(i.github.configFile(name));
    const defaults = yield* inherited(d, i.id);
    const settings = RepoConfig.configTextSettings(config, defaults);
    if (settings._tag === "Failure") return yield* new Conflict({ message: settings.failure });
    return RepoConfig.labels(settings.success);
  });

/**
 * The PRs a change to `pr`'s place acts on: its stack's open layers, or itself alone. The PR
 * asked is always among them, first when its stack no longer lists it (closed, or merged), so
 * every such change is made with the caller's token on at least that PR, and GitHub judges it.
 * The Rust acts on the open layers alone, so a PR whose stack has none acted on nothing:
 * differs on purpose.
 */
export const layersOf = (
  i: Installation,
  name: RepoName,
  pr: { readonly number: PrNumber; readonly stack: Option.Option<{ readonly number: PrNumber }> },
) =>
  Effect.map(
    onGitHub(
      Option.match(pr.stack, {
        onNone: () => Effect.succeed<ReadonlyArray<PrNumber>>([]),
        onSome: (stack) => i.github.stackLayers(name, stack.number),
      }),
    ),
    (open): ReadonlyArray<PrNumber> => (open.includes(pr.number) ? open : [pr.number, ...open]),
  );

/** `layers`: `layersOf` the PR `number`, read as the App. */
export const layers = (i: Installation, name: RepoName, number: PrNumber) =>
  Effect.flatMap(onGitHub(i.github.pullRequest(name, number)), (pr) => layersOf(i, name, pr));

/**
 * A refusal of a stack past `MAX_RELABELED`, in the words of the route that met it: what
 * MergeLoop does to at most that many at once, and what the caller can do instead.
 */
export const tooManyLayers = (count: number, does: string, then: string) =>
  new Conflict({ message: `The PR is in a stack of ${count} PRs: MergeLoop ${does}. ${then}` });

/**
 * `queue`, as an update calls it: the trigger label on the PR, as the caller, only while its
 * branch is at the head this request left it at or read: checked before the label goes on, and
 * after, when a label put on a later proposal's content comes off again. GitHub has no
 * compare-and-swap for a label: between the check after and the label's removal, a later
 * proposal's own label could go on, and come off with it.
 */
const queue = (
  d: RepoDeps,
  i: Installation,
  token: Redacted.Redacted<string>,
  name: RepoName,
  repoId: number,
  number: number,
  seen: Seen,
) =>
  Effect.gen(function* () {
    const labels = yield* repoLabels(d, i, name);
    const still = (o: Files.Ownership) =>
      Option.contains(o.head, seen.sha) &&
      o.prs.some((p) => p.number === number && p.base === seen.base);
    if (!still(yield* ownership(d, i, name, seen.branch))) {
      return yield* changedSince(seen.branch);
    }
    yield* asUser(name)(User.addLabels(i.http, token, name, number, [labels.trigger]));
    // Overtaken while the label went on: the branch is no longer MergeLoop's at the head this
    // request meant to queue, or the PR was closed or retargeted. Its label comes off again.
    const after = yield* Effect.result(ownership(d, i, name, seen.branch));
    if (after._tag === "Failure" && after.failure._tag !== "Conflict") return yield* after.failure;
    if (after._tag === "Failure" || !still(after.success)) {
      yield* asUser(name)(User.removeLabel(i.http, token, name, number, labels.trigger));
      return yield* changedSince(seen.branch);
    }
    yield* d.wake.relabeled(i.id, { repoId, name }, [number]);
  });

/**
 * `dequeue`: the queue labels off the PR and its stack, as the caller. A stack past
 * `MAX_RELABELED` is refused with `then`: what the caller can do instead.
 */
export const dequeue = (
  d: Pick<RepoDeps, "settings" | "instance" | "wake">,
  i: Installation,
  token: Redacted.Redacted<string>,
  name: RepoName,
  repoId: number,
  number: number,
  then: string,
) =>
  Effect.gen(function* () {
    const labels = yield* repoLabels(d, i, name);
    const all = yield* layers(i, name, number as PrNumber);
    // Counted before any label comes off: a stack the budget cannot take out whole is left as it is.
    if (all.length > MAX_RELABELED) {
      return yield* tooManyLayers(
        all.length,
        `takes at most ${MAX_RELABELED} out of the queue at once`,
        then,
      );
    }
    for (const n of all) {
      for (const label of [labels.trigger, labels.priority]) {
        yield* asUser(name)(User.removeLabel(i.http, token, name, n, label));
      }
    }
    yield* d.wake.relabeled(i.id, { repoId, name }, all);
  });

/** `queue_update`: the update's PR queued as the caller; a refusal goes with it, as its note. */
const queueUpdate = (
  d: RepoDeps,
  i: Installation,
  token: Redacted.Redacted<string>,
  name: RepoName,
  repoId: number,
  file: ApiViews.UpdatedFileView,
  pull_request: ApiViews.PullRequestRef,
  seen: Seen,
): Effect.Effect<UpdatePullView> =>
  Effect.flatMap(
    Effect.result(queue(d, i, token, name, repoId, pull_request.number, seen)),
    (queued) =>
      queued._tag === "Success"
        ? Effect.succeed<UpdatePullView>({ file, pull_request, queued: true, note: null })
        : Effect.map(
            reason(queued.failure, "MergeLoop could not queue this PR."),
            (note): UpdatePullView => ({ file, pull_request, queued: false, note }),
          ),
  );

/**
 * `repo_skill`: the skill as the repo has it, in one read: its state, the paths an update
 * writes, whether MergeLoop's open PR has the current skill there already, and the default
 * branch's head.
 */
const repoSkill = (i: Installation, name: RepoName) =>
  Effect.gen(function* () {
    const lookups = SKILL_DIRS.flatMap(skillLookups);
    const found = yield* onGitHub(i.files.objectsAt(name, lookups, SKILL_BRANCH));
    const copies: Array<readonly [string, Option.Option<string>]> = [];
    const onBranch: Array<readonly [string, Option.Option<string>]> = [];
    const legacy: Array<string> = [];
    // The skill's path in each skills dir MergeLoop may write: setup's, too (`skill_paths`).
    const writable: Array<string> = [];
    SKILL_DIRS.forEach((dir, k) => {
      const copy = skillCopy(found.objects.slice(k * SKILL_LOOKUPS, (k + 1) * SKILL_LOOKUPS));
      if (Option.isNone(copy)) return;
      const path = skillFile(dir, SKILL_NAME);
      writable.push(path);
      onBranch.push([path, copy.value.onBranch]);
      copies.push([path, copy.value.text]);
      if (copy.value.legacy) legacy.push(skillFile(dir, LEGACY_SKILL_NAME));
    });
    const [state, paths] = skillPlan(copies, legacy);
    // A view names MergeLoop's PR into the default branch, and only while no other's is open.
    const allOurs = found.pullRequests.every((p) => p.ours);
    const open = allOurs ? into(found.pullRequests, found.head.branch) : Option.none();
    const view: SkillView = {
      state,
      paths,
      legacy,
      default_branch: found.head.branch,
      pull_request: Option.getOrNull(Option.map(open, pullRequestRef)),
      pull_request_current:
        Option.isSome(open) &&
        onBranch
          .filter(([p]) => paths.includes(p))
          .every(([, text]) => Option.contains(text, SKILL)),
    };
    // The open PRs found, whoever's: a proposal must leave another's alone.
    return {
      view,
      head: found.head,
      prs: found.pullRequests,
      writable,
      openHead: Option.map(open, (p) => p.head),
    };
  });

/** `propose_skill`: a PR that writes the current skill to `skill.paths`, deleting the old copies. */
const proposeSkill = (
  d: RepoDeps,
  i: Installation,
  name: RepoName,
  skill: SkillView,
  base: Files.BranchFile,
) =>
  i.files.proposeFile(
    name,
    {
      base,
      files: skill.paths.map((p) => [p, SKILL] as const),
      removed: skill.legacy,
      branch: SKILL_BRANCH,
      title: SKILL_TITLE,
      body: skillBody(skill.paths, skill.legacy, base.branch),
    },
    ledgerFor(d, i.id, name),
  );

const logged = (message: string, annotations: Record<string, unknown>) =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(annotations));

/** The five routes, as `SettingsHandlers` takes them. */
export const repoRoutes = (d: RepoDeps) => {
  /** The installation of `id`, as `installation(&app, id)`, and GitHub's failures answered. */
  const gh = <A, R>(id: number, f: (i: Installation) => Effect.Effect<A, ApiError, R>) =>
    d.access.withInstallation(id, f);

  return {
    repoConfig: ({ params }: { readonly params: RepoParams }) =>
      Effect.gen(function* () {
        const id = yield* repo(params.id, params.owner, params.name);
        const name = repoOf(params.owner, params.name);
        return yield* gh(id, (i) =>
          Effect.gen(function* () {
            const { at, file } = yield* onGitHub(i.files.configFile(name));
            const defaults = RepoConfig.configPathInherit(at, yield* inherited(d, id));
            const parsed = RepoConfig.fromFileAt(at, Option.getOrUndefined(file.text), defaults);
            const prs = yield* onGitHub(i.files.openPrs(name, CONFIG_BRANCH));
            const open = prs.every((p) => p.ours) ? into(prs, file.branch) : Option.none();
            // Edits start from MergeLoop's open PR, so updating it keeps the changes in it.
            const text = Option.isSome(open)
              ? yield* onGitHub(
                  i.files.branchFile(name, CONFIG_BRANCH, RepoConfig.configPathPath(at)),
                )
              : file.text;
            const read = RepoConfig.fromFileAt(at, Option.getOrUndefined(text), defaults);
            const settings = read._tag === "Success" ? read.success : defaults;
            const view: ApiViews.RepoConfigView = {
              follows: Option.match(text, {
                onNone: () => true,
                onSome: (t) => RepoConfig.writtenIn(settings, t, defaults),
              }),
              settings: settingsView(settings),
              defaults: settingsView(defaults),
              efforts: [...RepoConfig.EFFORTS],
              providers: Provider.SUPPORTED.map(providerView),
              path: RepoConfig.configPathPath(at),
              has_file: Option.isSome(file.text),
              default_branch: file.branch,
              error: parsed._tag === "Failure" ? parsed.failure : null,
              pull_request: Option.getOrNull(Option.map(open, pullRequestRef)),
            };
            return view;
          }).pipe(withBudget(BUDGETS.repoConfig)),
        );
      }),

    proposeRepoConfig: ({
      params,
      payload,
    }: {
      readonly params: RepoParams;
      readonly payload: typeof ApiViews.RepoSettingsIn.Type;
    }) =>
      Effect.gen(function* () {
        yield* workspace(params.id);
        const id = yield* repo(params.id, params.owner, params.name);
        const name = repoOf(params.owner, params.name);
        const repoId = yield* seenId(id, name);
        const token = yield* githubToken;
        const caller = yield* CurrentCaller;
        const settings = settingsOf(payload);
        const why = Option.orElse(RepoConfig.check(settings), () => outOfBounds(settings));
        if (Option.isSome(why)) return yield* new Unprocessable({ message: why.value });
        return yield* gh(id, (i) =>
          Effect.gen(function* () {
            const { at, file: base } = yield* onGitHub(i.files.configFile(name));
            const defaults = RepoConfig.configPathInherit(at, yield* inherited(d, id));
            const content = RepoConfig.toYaml(settings, defaults);
            if (Option.contains(base.text, content)) {
              return yield* new Conflict({
                message: `\`${base.branch}\` already has these settings.`,
              });
            }
            const skills = Option.isSome(base.text) ? [] : (yield* repoSkill(i, name)).writable;
            // The one decision the branch is MergeLoop's, before anything is written: its labels too.
            const own = yield* ownership(d, i, name, CONFIG_BRANCH);
            const open = into(own.prs, base.branch);
            const path = RepoConfig.configPathPath(at);
            const onBranch = Option.isSome(open)
              ? yield* onGitHub(i.files.branchFile(name, CONFIG_BRANCH, path))
              : Option.none<string>();
            const losesComments = [base.text, onBranch].some((t) =>
              Option.exists(t, (text) => RepoConfig.losesCommentsOf(settings, text, defaults)),
            );
            yield* mayPushNow(i.http, caller, name);
            // A queued PR stays queued through a push: this one has to wait for a human.
            if (Option.isSome(open) && dequeuesFirst(losesComments, base.text, defaults)) {
              yield* dequeue(
                d,
                i,
                token,
                name,
                repoId,
                open.value.number,
                "Take the stack out of the queue, then propose again.",
              );
            }
            const [title, body] = configPr(
              settings,
              at,
              Option.isSome(base.text),
              base.branch,
              skills,
            );
            const pr = yield* onGitHub(
              i.files.proposeFile(
                name,
                {
                  base,
                  files: [[path, content] as const, ...skills.map((p) => [p, SKILL] as const)],
                  removed: [],
                  branch: CONFIG_BRANCH,
                  title,
                  body,
                },
                ledgerFor(d, i.id, name),
              ),
            );
            yield* logged("proposed repo settings", {
              installation: id,
              repo: name.toString(),
              pr: pr.number,
            });
            const ref = pullRequestRef(pr);
            if (losesComments) return held("settings", ref, LOSES_COMMENTS);
            if (yield* repoQueues(d, id, repoId)) {
              return yield* queueUpdate(d, i, token, name, repoId, "settings", ref, {
                branch: CONFIG_BRANCH,
                sha: pr.head,
                base: base.branch,
              });
            }
            return held("settings", ref, NOT_QUEUING);
          }).pipe(withBudget(BUDGETS.proposeRepoConfig)),
        );
      }),

    repoSkill: ({ params }: { readonly params: RepoParams }) =>
      Effect.gen(function* () {
        const id = yield* repo(params.id, params.owner, params.name);
        const name = repoOf(params.owner, params.name);
        return yield* gh(id, (i) =>
          Effect.map(repoSkill(i, name), (s) => s.view).pipe(withBudget(BUDGETS.repoSkill)),
        );
      }),

    updateRepoSkill: ({ params }: { readonly params: RepoParams }) =>
      Effect.gen(function* () {
        yield* workspace(params.id);
        const id = yield* repo(params.id, params.owner, params.name);
        const name = repoOf(params.owner, params.name);
        const repoId = yield* seenId(id, name);
        const token = yield* githubToken;
        const caller = yield* CurrentCaller;
        return yield* gh(id, (i) =>
          Effect.gen(function* () {
            const { view: skill, head: base } = yield* repoSkill(i, name);
            if (skill.state === "current") {
              return yield* new Conflict({
                message: `\`${base.branch}\` already has the current skill.`,
              });
            }
            yield* ownership(d, i, name, SKILL_BRANCH);
            yield* mayPushNow(i.http, caller, name);
            const pr = yield* onGitHub(proposeSkill(d, i, name, skill, base));
            yield* logged("proposed the current skill", {
              installation: id,
              repo: name.toString(),
              pr: pr.number,
            });
            const ref = pullRequestRef(pr);
            if (yield* repoQueues(d, id, repoId)) {
              return yield* queueUpdate(d, i, token, name, repoId, "skill", ref, {
                branch: SKILL_BRANCH,
                sha: pr.head,
                base: base.branch,
              });
            }
            return held("skill", ref, NOT_QUEUING);
          }).pipe(withBudget(BUDGETS.updateRepoSkill)),
        );
      }),

    updateRepo: ({ params }: { readonly params: RepoParams }) =>
      Effect.gen(function* () {
        yield* workspace(params.id);
        const id = yield* repo(params.id, params.owner, params.name);
        const name = repoOf(params.owner, params.name);
        const repoId = yield* seenId(id, name);
        const token = yield* githubToken;
        const caller = yield* CurrentCaller;
        const skip = (why: string): ApiViews.RepoUpdateView => ({
          skipped: why,
          pulls: [],
          failed: null,
        });
        const state = yield* repoState(d, id, repoId);
        if (!Option.exists(state, isOn)) return skip("MergeLoop is off on this repo.");
        return yield* gh(id, (i) =>
          Effect.gen(function* () {
            // GitHub's word that the caller may push, asked once for both halves.
            let pushes = false;
            const mayPush = Effect.suspend(() =>
              pushes
                ? Effect.void
                : Effect.tap(
                    mayPushNow(i.http, caller, name),
                    Effect.sync(() => {
                      pushes = true;
                    }),
                  ),
            );
            const { at, file } = yield* onGitHub(i.files.configFile(name));
            if (Option.isNone(file.text)) return skip(`${file.branch} has no config file.`);
            const text = file.text.value;
            const defaults = RepoConfig.configPathInherit(at, yield* inherited(d, id));
            const read = RepoConfig.fromFileAt(at, text, defaults);
            if (read._tag === "Failure") return skip(read.failure);
            const settings = read.success;

            const pulls: Array<UpdatePullView> = [];
            const prs = yield* onGitHub(i.files.openPrs(name, CONFIG_BRANCH));
            const open = into(prs, file.branch);
            const onBranch = Option.isSome(open)
              ? Option.some(
                  yield* onGitHub(
                    i.files.branchFile(name, CONFIG_BRANCH, RepoConfig.configPathPath(at)),
                  ),
                )
              : Option.none<Option.Option<string>>();
            const update = configUpdate(settings, text, onBranch, defaults);
            // Anything but leaving the file as it is goes through the one decision first.
            if (update !== "current") yield* ownership(d, i, name, CONFIG_BRANCH);
            let pr: Option.Option<Files.PullRef & { readonly head: string }> = Option.none();
            if (update === "propose") {
              yield* mayPush;
              pr = Option.some(
                yield* Effect.catch(
                  onGitHub(
                    i.files.proposeFile(
                      name,
                      {
                        base: file,
                        files: [
                          [
                            RepoConfig.configPathPath(at),
                            RepoConfig.toYaml(settings, defaults),
                          ] as const,
                        ],
                        removed: [],
                        branch: CONFIG_BRANCH,
                        title: REWRITE_TITLE,
                        body: rewriteBody(settings, defaults, at, text),
                      },
                      ledgerFor(d, i.id, name),
                    ),
                  ),
                  githubFailed("updated the settings PR", name),
                ),
              );
            } else if (update !== "current") {
              pr = open;
            }
            if (Option.isSome(pr)) {
              const ref = pullRequestRef(pr.value);
              const note =
                update === "leave"
                  ? "This PR changes the settings, so the update left it as it is."
                  : update === "keepComments"
                    ? "Updating this PR would drop comments, so the update left it as it is."
                    : RepoConfig.losesCommentsOf(settings, text, defaults)
                      ? LOSES_COMMENTS
                      : undefined;
              pulls.push(
                note === undefined
                  ? yield* queueUpdate(d, i, token, name, repoId, "settings", ref, {
                      branch: CONFIG_BRANCH,
                      sha: pr.value.head,
                      base: file.branch,
                    })
                  : held("settings", ref, note),
              );
            }

            // `update_skill`: the skill's PR, opened or brought up to date, and queued.
            const skill = yield* Effect.result(
              Effect.gen(function* () {
                const found = yield* repoSkill(i, name);
                const { view, head: base } = found;
                if (view.state === "current") return Option.none<UpdatePullView>();
                yield* ownership(d, i, name, SKILL_BRANCH);
                const [ref, sha] =
                  view.pull_request !== null &&
                  view.pull_request_current &&
                  Option.isSome(found.openHead)
                    ? [view.pull_request, found.openHead.value]
                    : yield* Effect.gen(function* () {
                        yield* mayPush;
                        const pushed = yield* Effect.catch(
                          onGitHub(proposeSkill(d, i, name, view, base)),
                          githubFailed("updated the skill PR", name),
                        );
                        return [pullRequestRef(pushed), pushed.head] as const;
                      });
                return Option.some(
                  yield* queueUpdate(d, i, token, name, repoId, "skill", ref, {
                    branch: SKILL_BRANCH,
                    sha,
                    base: base.branch,
                  }),
                );
              }),
            );
            yield* logged("updated from the dashboard", {
              installation: id,
              repo: name.toString(),
              pulls: pulls.length,
            });
            if (skill._tag === "Success") {
              return {
                skipped: null,
                pulls: [...pulls, ...Option.toArray(skill.success)],
                failed: null,
              };
            }
            return {
              skipped: null,
              pulls,
              failed: yield* reason(skill.failure, "MergeLoop could not update the skill."),
            };
          }).pipe(withBudget(BUDGETS.updateRepo)),
        );
      }),
  };
};

/** The path of a route on one repo: the workspace, the owner and the name. */
export interface RepoParams {
  readonly id: number | OutOfRange;
  readonly owner: string;
  readonly name: string;
}
