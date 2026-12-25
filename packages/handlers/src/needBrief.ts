// What the agent does about a need, in words: `brief`, `args`, `threads`, `daemon_brief`, `fill`,
// `waiting` and the text half of `view` in `crates/web/src/need.rs`. Other people's agents read
// these briefs, so each is the Rust's, byte for byte: the templates as the Rust writes them, and
// `fill` replacing its placeholders in the Rust's order.
import type { V1 } from "@mergeloop/api";
import type { NeedViews } from "@mergeloop/api/routes";
import { type Decided, exitCode, type Need } from "./needDecide.ts";

/** Who reads a need's brief: what it may do on GitHub differs. */
export type Reader =
  /** An agent that commits, pushes, and acts on GitHub itself. */
  | "agent"
  /**
   * An agent that `mergeloop daemon` runs on a PR it built, as the App's bot: it changes files
   * only, and the daemon commits, pushes, replies and resolves for it once it ends.
   */
  | "daemon";

/** The lines the daemon's agent ends with: `MERGELOOP_REPLY:` and the rest of the Rust's resolver. */
export const REPLY = "MERGELOOP_REPLY:";
export const RESOLVE = "MERGELOOP_RESOLVE:";
export const COMMIT = "MERGELOOP_COMMIT:";

/** The PR's `mergeloop call` arguments. */
export const args = (repo: string, pr: number): string => `'{"repo":"${repo}","number":${pr}}'`;

/** The command that lists the PR's review threads. */
export const threads = (repo: string, pr: number): string => {
  const at = repo.indexOf("/");
  const [owner, name] = at < 0 ? [repo, ""] : [repo.slice(0, at), repo.slice(at + 1)];
  return `\`gh api graphql -f query='{ repository(owner: "${owner}", name: "${name}") { pullRequest(number: ${pr}) { reviewThreads(first: 100) { nodes { id isResolved path line comments(first: 20) { nodes { author { login } body } } } } } } }'\``;
};

/** What the daemon does once its agent ends. */
const DAEMON_AFTER =
  "You work in a checkout of the PR's branch, and `gh` acts as MergeLoop's App, which opened the PR. Change files only: do not commit, push, reply or resolve. Once you end, MergeLoop commits your change as one commit, pushes it, then posts your replies, each naming that commit, and resolves the threads you name.";

const DAEMON_THREADS = `Review threads{on} hold the PR: {detail}. Work each unresolved one now. {after}

1. List the unresolved review threads of #{pr}: {threads}. MergeLoop's own findings, with their ids and evidence: \`mergeloop call get_agent_review {args}\`.
2. Read each thread and the code it points at. Fix it, at every place its **Also at** names, or decide it doesn't apply, for a reason the code shows: a file and line, a test, a doc. Only a call on scope, product or design, access you lack, or a change outside the repo is for a human.
3. End your last message with a line \`{REPLY} <thread id> <reply>\` for each thread you worked: one line on what changed, or the reason it doesn't apply. Then a line \`{RESOLVE} <thread id>\` for each you fixed or that doesn't apply. Another reviewer's thread that needs a human: reply with the decision needed and who should make it, and do not resolve it. If you changed files, end with a line \`{COMMIT} <subject>\`, the commit's one-line subject.

MergeLoop's reviewer reads no reply from the App, so a finding of its that doesn't apply is settled by resolving its thread, with the reason as your reply. Leave each thread MergeLoop's review marked **For a human** to them, with no reply: resolving it answers it as fine as it is. Never approve the PR.`;

const DAEMON_CHANGES = `A reviewer whose approval the branch requires asked for changes{on}. {after}

Read their review, \`gh pr view {pr} --repo {repo} --json reviews\`, and their comments on its lines in the review threads: {threads}. Make the changes. End your last message with a line \`{REPLY} <thread id> <reply>\` for each of their threads, one line on what changed, and a line \`{COMMIT} <subject>\`, the commit's one-line subject. The PR goes on once they approve.`;

const THREADS = `Review threads{on} hold the PR: {detail}. Work each unresolved one now, without waiting to be asked:

1. List the unresolved review threads of #{pr}: {threads}. MergeLoop's own findings, with their ids and evidence: \`mergeloop call get_agent_review {args}\`.
2. Read each thread and the code it points at. Fix it, at every place its **Also at** names, or decide it doesn't apply, for a reason the code shows: a file and line, a test, a doc. Only a call on scope, product or design, access you lack, or a change outside the repo is for a human.
3. Commit the fixes together, as few commits as you can: each push gets a new review. Fetch the PR's branch and rebase your new commits onto it, then push once. Leave the base branch and its conflicts to MergeLoop.
4. Reply in each thread you worked: the fix's short SHA and one line on what changed, or the reason it doesn't apply. Then resolve it: \`gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "ID"}) { thread { isResolved } } }'\`. Resolve only after the push. Another reviewer's thread that needs a human: reply with the decision needed and who should make it, and leave it unresolved.
5. To have MergeLoop's reviewer settle one of its findings now, rather than on the next push, reply in its thread mentioning MergeLoop's App, as the review's summary names it, with why it doesn't apply. The agent reads the code again, answers in the thread, and withdraws the finding if your reason holds.

Leave each thread MergeLoop's review marked **For a human** to them: resolving it answers it as fine as it is. Never approve a PR you built. Then run \`{then}\`.`;

/** The Rust's templates by their names in `crates/web/src/need.rs`: for a test that compares. */
export const TEMPLATES = { DAEMON_AFTER, DAEMON_THREADS, DAEMON_CHANGES, THREADS } as const;

/** Where a need is on the PR: ` on #4, a layer of its stack,` for a layer, else nothing. */
const onLayer = (need: Need, number: number): string =>
  need.layer !== null && need.layer !== number ? ` on #${need.layer}, a layer of its stack,` : "";

/**
 * A brief's template with the need's placeholders filled, `{then}` too when given: in one pass, each
 * placeholder of the template replaced by its value as written. A value holding `$&`, or a
 * `{placeholder}` of its own (a check's name, a config error), comes out as it is. The Rust replaces
 * one placeholder after another, so a detail holding `{repo}` would have had the repo's name put in:
 * differs on purpose.
 */
export const fill = (text: string, need: Need, status: V1.PullStateView, then?: string): string => {
  const { repo, number } = status;
  const pr = need.layer ?? number;
  const values: Readonly<Record<string, string | undefined>> = {
    on: onLayer(need, number),
    detail: need.detail,
    repo,
    pr: String(pr),
    threads: threads(repo, pr),
    args: args(repo, pr),
    after: DAEMON_AFTER,
    REPLY,
    RESOLVE,
    COMMIT,
    then,
  };
  return text.replace(/\{(\w+)\}/g, (all, name: string) => values[name] ?? all);
};

/** What the agent does about the need: `then` is the command it runs once it is done. */
export const brief = (need: Need, status: V1.PullStateView, then: string): string => {
  const { repo, number } = status;
  const pr = need.layer ?? number;
  const on = onLayer(need, number);
  // A detail is a sentence of its own, which these briefs end themselves.
  const detail = need.detail.replace(/\.+$/, "");
  const a = args(repo, pr);
  switch (need.kind) {
    case "queue":
      return `#${number} is not queued. Queue it with \`mergeloop call queue_pull ${a}\`, then run \`${then}\`.`;
    case "wait":
      return `Nothing for you yet: ${detail}. Run \`${then}\`.`;
    case "threads":
      return fill(THREADS, need, status, then);
    case "changes":
      return `A reviewer whose approval the branch requires asked for changes${on}. Read their review (\`gh pr view ${pr} --repo ${repo} --comments\`), make the changes, fetch the PR's branch and rebase your new commits onto it, and push once. Leave the base branch and its conflicts to MergeLoop. Reply to each of their comments with what changed. The PR goes on once they approve. Then run \`${then}\`.`;
    case "draft":
      return `#${pr} is a draft${on}. If its work is done, publish it with \`gh pr ready ${pr} --repo ${repo}\`. If not, finish it first, or tell the user it waits on them. Then run \`${then}\`.`;
    case "review_failed":
      if (need.unposted === true)
        return `MergeLoop's review${on} could not be posted in full on GitHub. If you authored #${pr}, post it again with \`mergeloop call retry_agent_review ${a}\`, which runs no review, then run \`${then}\`. If the retry is refused as you are not its author, tell the user its author can post it again the same way, or push to #${pr} to have it reviewed again, then run \`${then}\` in the background. If its retries are spent, push to #${pr}, and it is reviewed again; then run \`${then}\`.`;
      return `MergeLoop's review${on} failed. Read why with \`mergeloop call get_agent_review ${a}\`. If it says \`refused\`, the agent does not review #${pr} at all and a retry gives the same answer: tell the user to split it into smaller PRs or have a human review it on GitHub, then run \`${then}\` in the background. If it has \`ran_out\`, the agent ran out of its time or turns, and a retry on the same budget fails the same way: skip the retry, and tell the user a human reviews #${pr} on GitHub, then run \`${then}\` in the background. Otherwise, if you authored #${pr}, retry the review with \`mergeloop call retry_agent_review ${a}\`, as yourself: with \`mergeloop login\`, or \`MERGELOOP_TOKEN=$(gh auth token)\` in front of the command, because an App's installation token names no user and is refused. Then run \`${then}\`. If the retry is refused, as when you are not its author or its retries are spent, a human reviews #${pr} on GitHub instead, approving it or requesting changes: tell the user, then run \`${then}\` in the background.`;
    case "human":
      return `It waits on a human: ${detail}. Nothing here is yours to do. Tell the user what it waits for, then run \`${then}\` in the background: it returns once something changes.`;
    case "ejected":
      return `MergeLoop ejected #${number}: ${detail}. Fix the cause on its branch, then fetch the branch, rebase your new commits onto it, and push. Then run \`${then}\`, which queues it again.`;
    case "removed":
      return `#${number} was taken out of the queue (${detail}), not by a failure. Don't queue it again unless the user asks you to: if they do, run \`mergeloop call queue_pull ${a}\`. Tell the user, then run \`${then}\` in the background: it returns once someone queues it again.`;
    case "merged":
      return detail === ""
        ? `#${number} merged outside MergeLoop. Nothing is left to do.`
        : `#${number} merged, as ${detail}. Nothing is left to do.`;
    case "off":
      return `MergeLoop does not queue ${repo}: ${detail}. Nothing here is yours to do unless the user asks: tell them.`;
  }
};

/** What the agent the daemon runs does about the need, when it is one an agent works. */
export const daemonBrief = (need: Need, status: V1.PullStateView): string | undefined => {
  switch (need.kind) {
    case "threads":
      return fill(DAEMON_THREADS, need, status);
    case "changes":
      return fill(DAEMON_CHANGES, need, status);
    default:
      return undefined;
  }
};

/** The text half of the Rust's `view`: the need decided, told to `reader`. */
export const needView = (
  status: V1.PullStateView,
  decided: Decided,
  reader: Reader,
): NeedViews.NeedView => {
  const { need, id, command } = decided;
  return {
    brief:
      reader === "daemon"
        ? (daemonBrief(need, status) ?? brief(need, status, command))
        : brief(need, status, command),
    needs: need.kind,
    exit_code: exitCode(need.kind),
    id,
    repo: status.repo,
    number: status.number,
    layer: need.layer,
    // biome-ignore lint/suspicious/noThenProperty: the Rust's field, which agents read.
    then: command,
    status,
  };
};

/** A need the agent already saw, while it waits for the next. */
export const waiting = (view: NeedViews.NeedView): NeedViews.NeedView => ({
  ...view,
  needs: "wait",
  exit_code: exitCode("wait"),
  brief: `Nothing new since \`${view.id}\`. Run \`${view.then}\` again.`,
});
