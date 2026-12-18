// The job program's run: `crates/mergepatrol/src/job.rs`'s `run_to` and `run`, for a rebase.
// It fetches the job's repository, checks the PR's head and the trunk are still there, brings the
// head up to date as the spec asks, and writes the result, and the bundle of what it made, as
// `packages/protocol` defines them. A failure is the job's result, never the program's.
//
// The agent's resolution of a conflict is the next layer's: here a conflict ends the job as the
// Rust's does when it is left for later, or when no agent can be given it.
import { constants } from "node:fs";
import { type FileHandle, mkdir, mkdtemp, open, opendir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve as absolute, join } from "node:path";
import { Ci, Provider, Spend, Trailers } from "@mergeloop/core";
import {
  BUNDLE_FILE,
  type JobEvent,
  type JobOutcome,
  type JobSpec,
  Pins,
  RESULT_FILE,
} from "@mergeloop/protocol";
import * as Option from "effect/Option";
import { agentOf } from "./agent/resolver.ts";
import { answer } from "./answerTask.ts";
import * as Budget from "./budget.ts";
import * as Child from "./child.ts";
import * as Command from "./command.ts";
import { AgentOverTurns, AgentTimedOut, AgentUnavailable } from "./errors.ts";
import { fix } from "./fixTask.ts";
import * as Arg from "./git/arg.ts";
import * as Git from "./git/git.ts";
import { bounded } from "./markers.ts";
import { resolvePrompt, type Stopped } from "./prompts.ts";
import { review, reviewTurns } from "./reviewTask.ts";
import type { Verify } from "./verify.ts";

/** How a rebase's failure starts when it stopped at a conflict, as `leave_conflicts` asks. */
export const LEFT_CONFLICT = "it conflicts";

export { AgentOverTurns, AgentTimedOut, AgentUnavailable } from "./errors.ts";

const event = (events: Array<JobEvent>, kind: string, message: string) => {
  console.error(`${kind}: ${message}`);
  events.push({ kind, message });
};

/**
 * The checks the agent runs: the repo's verify commands, or, for a repo that sets none, the
 * commands its own CI runs for a pull request, read from the checkout. MergeLoop runs only the
 * configured ones itself.
 */
export const checksFor = async (
  spec: JobSpec,
  dir: string,
  events: Array<JobEvent>,
): Promise<Verify> => {
  if (spec.verify.length > 0) return { _tag: "Configured", commands: spec.verify };
  let ci: Array<string>;
  try {
    ci = await checksFromCi(dir);
  } catch (e) {
    if (!(e instanceof Budget.Spent)) throw e;
    // As the Rust gets none from a workflow it cannot read: they are the agent's hints, never a
    // reason to fail a job. Its owner is told which bound, and what to do.
    event(
      events,
      "verify",
      `the repo sets no verify commands, and its CI's checks were not read: .github/workflows ${PAST[e.bound]}. Set verify to name the checks to run.`,
    );
    return { _tag: "None" };
  }
  if (ci.length === 0) return { _tag: "None" };
  event(events, "verify", `the repo sets no verify commands: ${ci.length} from its CI`);
  return { _tag: "Ci", commands: ci };
};

/** The most of a workflow read: one past it is not read at all. */
export const WORKFLOW_MAX = 1024 * 1024;
/** What a read of a file asks for at a time. */
export const READ_CHUNK = 64 * 1024;

/**
 * What reading the CI's workflows is one step of, with its budget: the bytes of every name listed
 * and every workflow read, in all; the entries listed, whatever each turns out to be; and its time.
 * Past any, the agent gets no checks from CI, and the job says why.
 */
export const CI_READ: Budget.Bounds = { bytes: 16 * 1024 * 1024, entries: 1_000, ms: 10_000 };

/** What a repo past each of `CI_READ`'s bounds has done, as its owner is told. */
const PAST: Record<Budget.Bound, string> = {
  bytes: `holds past ${CI_READ.bytes / (1024 * 1024)} MiB of workflows`,
  entries: `holds past ${CI_READ.entries} entries`,
  time: `took past ${CI_READ.ms / 1_000}s to read`,
};

/**
 * `path` opened for reading if it is a regular file (a link to one followed, as the Rust's
 * `is_file` does), else nothing. What it is is told by the open file itself, and the open cannot
 * block: a path swapped for a pipe or a device between a look and the open is never waited on.
 */
export const openRegular = async (path: string): Promise<FileHandle | undefined> => {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if ((await file.stat()).isFile()) return file;
  } catch {
    // Told nothing: not a file to read.
  }
  await file.close().catch(() => undefined);
  return undefined;
};

/**
 * A workflow's text, as the Rust reads it: a regular file, and all of it UTF-8. Never a pipe it
 * would wait on or a device it would read for ever. A file past `WORKFLOW_MAX` bytes is not read,
 * nor one that grows as it is read. Every read is checked against `within` and spent from it, a
 * file not kept included.
 */
const readWorkflow = async (path: string, within: Budget.Budget): Promise<string | undefined> => {
  Budget.check(within);
  const file = await openRegular(path);
  if (file === undefined) return undefined;
  try {
    // One buffer, the size the file says it is and one more, at most one past the bound. Filled,
    // the file is past the bound, or grew as it was read: not read.
    const bytes = Buffer.allocUnsafe(Math.min((await file.stat()).size + 1, WORKFLOW_MAX + 1));
    let got = 0;
    // Until its end: a read may give less than it was asked for. Each read spent checks the
    // budget, so it is checked before the next.
    while (got < bytes.length) {
      const want = Budget.readable(within, Math.min(READ_CHUNK, bytes.length - got));
      const { bytesRead } = await file.read(bytes, got, want, null);
      Budget.read(within, bytesRead);
      if (bytesRead === 0) return Git.utf8(bytes.subarray(0, got));
      got += bytesRead;
    }
    return undefined;
  } catch (e) {
    if (e instanceof Budget.Spent) throw e;
    return undefined;
  } finally {
    await file.close().catch(() => undefined);
  }
};

/** What is in a directory, a few entries at a time, in whatever order. */
async function* entries(at: string): AsyncIterable<string> {
  for await (const entry of await opendir(at)) yield entry.name;
}

/**
 * The commands the repo's own workflows run for a pull request, read from the checkout, one
 * workflow at a time by `verify`: only the commands are kept. All of it is one step, held to
 * `within`: each entry `list` gives is counted as it is listed, and its name spent, before it is
 * kept or opened; only a workflow's name is opened. The budget is checked after the last work, so
 * nothing worked out past a bound is given.
 */
export const checksFromCi = async (
  dir: string,
  list: (at: string) => AsyncIterable<string> | Iterable<string> = entries,
  within: Budget.Budget = Budget.of("reading the CI's workflows", CI_READ),
  verify: (files: ReadonlyArray<readonly [string, string]>) => Array<string> = Ci.verifyFromCi,
): Promise<Array<string>> => {
  const at = join(dir, ".github/workflows");
  const names: Array<Buffer> = [];
  Budget.check(within);
  try {
    for await (const name of list(at)) {
      Budget.entry(within);
      const bytes = Buffer.from(name);
      Budget.read(within, bytes.length);
      names.push(bytes);
    }
  } catch (e) {
    if (e instanceof Budget.Spent) throw e;
    return [];
  }
  // The workflows in a fixed order, so a review of the same head sees the same commands: by the
  // bytes of their names, as the Rust's `str` orders them.
  names.sort(Buffer.compare);
  const commands: Array<string> = [];
  for (const bytes of names) {
    const name = bytes.toString();
    // What `Ci.verifyFromCi` would take no command from is not read: as the Rust's result.
    if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
    const text = await readWorkflow(join(at, name), within);
    if (text === undefined) continue;
    const found = verify([[name, text]]);
    Budget.check(within);
    // As `Ci.verifyFromCi` takes them all at once: each command once, at most `Ci.MAX`.
    for (const command of found) {
      if (commands.includes(command)) continue;
      commands.push(command);
      if (commands.length === Ci.MAX) return commands;
    }
  }
  Budget.check(within);
  return commands;
};

/** Runs the repo's verify commands in `dir`, which must pass after `what` the agent did. */
export const verify = async (
  spec: JobSpec,
  dir: string,
  what: string,
  events: Array<JobEvent>,
  timeoutMs = Command.VERIFY_TIMEOUT_MS,
) => {
  for (const cmd of spec.verify) {
    event(events, "verify", cmd);
    const ran = await Command.run(dir, cmd, timeoutMs);
    // Said in its log only: the result stays the Rust's.
    const left = Child.leftSaid(ran.left);
    if (left !== "") console.error(`verify: \`${cmd}\`${left}`);
    if (ran.timedOut) throw new Error(`\`${cmd}\` timed out`);
    if (!ran.passed)
      throw new Error(`\`${cmd}\` failed after ${what}:\n\`\`\`\n${ran.tail}\n\`\`\``);
  }
};

/** A line that begins as either of these, at the file's start or after a newline, is a marker. */
const OPENING = Buffer.from("\n<<<<<<< ");
const CLOSING = Buffer.from("\n>>>>>>> ");

/** What the marker check reads of a file at a time. */
export const MARKER_CHUNK = 64 * 1024;
/** The most of one file the marker check reads: a file past it fails the job. */
export const MARKER_FILE_MAX = 16 * 1024 * 1024;
/**
 * The marker check of one resolution's files is one step, with its budget: 64 MiB read of them in
 * all, 10,000 files, whatever each turns out to be, and a minute.
 */
export const MARKER_READ: Budget.Bounds = {
  bytes: 64 * 1024 * 1024,
  entries: 10_000,
  ms: 60_000,
};

const markerCheck = () => Budget.of("the marker check", MARKER_READ);

/**
 * Whether `file`, which the agent left in `dir`, has a line that begins as a conflict marker
 * does, as the Rust looks: only in a regular file (a link to one followed, as the open decides,
 * never waiting on one that is not), a missing one having none. Read a chunk at a time.
 *
 * Its bounds: it is an entry of `within`, counted, and its time checked, before it is opened,
 * whatever it is; every read asks for no more than `within` has left and is spent from it; and
 * at most `fileMax` bytes of it are read. A file it cannot read whole within them fails the job:
 * it is never taken as resolved. It reads bytes, so a file with bytes that are not UTF-8 is
 * checked too; and a read that fails once the file is open fails the job.
 */
export const markersIn = async (
  dir: string,
  file: string,
  within: Budget.Budget = markerCheck(),
  fileMax = MARKER_FILE_MAX,
): Promise<boolean> => {
  // Named as the repository names it: never where the job's checkout is.
  const unchecked = (why: string) =>
    new Error(`conflict markers could not be checked in ${file}: ${why}`);
  const spent = (e: unknown) =>
    e instanceof Budget.Spent
      ? unchecked(
          e.bound === "time"
            ? "past its time"
            : e.bound === "bytes"
              ? `past ${within.bounds.bytes} bytes in all`
              : `past ${within.bounds.entries} files`,
        )
      : e;
  try {
    Budget.entry(within);
  } catch (e) {
    throw spent(e);
  }
  const open = await openRegular(join(dir, file));
  if (open === undefined) {
    // Checked after the open, its last work, as is every answer it gives.
    try {
      Budget.check(within);
    } catch (e) {
      throw spent(e);
    }
    return false;
  }
  try {
    // The end of what was read before: a marker can start in it. A newline at first, for the
    // file's start.
    let carry = Buffer.from("\n");
    let read = 0;
    const chunk = Buffer.alloc(MARKER_CHUNK);
    for (;;) {
      const want = Budget.readable(within, Math.min(chunk.length, fileMax + 1 - read));
      const { bytesRead } = await open.read(chunk, 0, want, null);
      // Spent, which checks the time before the next read; and counted as read, so a sparse
      // file, or one that grows, is held to it too.
      Budget.read(within, bytesRead);
      if (bytesRead === 0) return false;
      read += bytesRead;
      if (read > fileMax) throw unchecked(`past ${fileMax} bytes`);
      const seen = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      if (seen.includes(OPENING) || seen.includes(CLOSING)) {
        Budget.check(within);
        return true;
      }
      carry = seen.subarray(1 - OPENING.length);
    }
  } catch (e) {
    throw spent(e);
  } finally {
    await open.close().catch(() => undefined);
  }
};

/** The first of a resolution's files left with a conflict marker, all one step with one budget. */
export const markersLeft = async (
  dir: string,
  files: ReadonlyArray<string>,
  within: Budget.Budget = markerCheck(),
): Promise<string | undefined> => {
  for (const f of files) if (await markersIn(dir, f, within)) return f;
  // Checked after its last work, files or none: past its budget it answers nothing.
  if (Budget.past(within) !== undefined)
    throw new Error("conflict markers could not be checked: past its time or its bounds");
  return undefined;
};

/** A job at work: its spec, in its checkout `dir`, with the checks its agent runs. */
interface Job {
  readonly spec: JobSpec;
  readonly dir: string;
  readonly out: string;
  readonly checks: Verify;
  readonly events: Array<JobEvent>;
}

/**
 * Has the agent resolve the conflict in `files`, where the update `stopped`, and checks what it
 * left: HEAD where it was, and no conflict markers. Gives the trailer of the commit it resolved,
 * which names the agent. Without one to give it: a conflict left for later, or a job with no key.
 */
const resolve = async (
  job: Job,
  files: ReadonlyArray<string>,
  stopped: Stopped,
  transcript: string,
): Promise<string> => {
  const { spec, dir, events } = job;
  event(events, "conflict", files.join(", "));
  if (spec.leave_conflicts) throw new Error(`${LEFT_CONFLICT} in ${files.join(", ")}`);
  if (Option.isNone(spec.resolver.api)) {
    const credential = Provider.credential(spec.resolver.provider);
    throw new Error(
      Option.match(spec.resolver.settings_url, {
        onSome: (url) =>
          `it conflicts in ${files.join(", ")}, and the workspace has no ${credential} for an agent to resolve that: add one in the dashboard's settings, ${url}`,
        onNone: () =>
          `it conflicts in ${files.join(", ")}, and the job has no ${credential} for an agent to resolve that`,
      }),
    );
  }
  const agent = agentOf(spec.resolver);
  const stoppedAt = await Git.revParse(dir, "HEAD");
  await mkdir(join(transcript, ".."), { recursive: true });
  const prompt = resolvePrompt({
    conflictedFiles: files,
    prTitle: spec.pr_title,
    prBody: spec.pr_body,
    stopped,
    trunk: spec.trunk,
    verify: job.checks,
  });
  const run = await agent.resolve(dir, prompt, transcript).catch((e: unknown) => {
    throw new Error(`the resolver failed: ${e instanceof Error ? e.message : String(e)}`);
  });
  const spend: Spend.Spend = {
    task: "rebase",
    done: run.outcome._tag === "Resolved",
    files: files.join(", "),
    turns: run.turns,
    costUsd: run.costUsd,
    model: Option.some(spec.resolver.model),
    effort: Option.some(spec.resolver.effort),
  };
  event(events, Spend.kind(spend), Spend.message(spend));
  const o = run.outcome;
  if (o._tag === "GaveUp") throw new Error(`the resolver gave up: ${o.why}`);
  if (o._tag === "Failed" || o._tag === "OverTurns")
    throw new Error(`the resolver failed: ${o.why}`);
  if (o._tag === "TimedOut") throw new AgentTimedOut(o.why);
  if (o._tag === "Unavailable") throw new AgentUnavailable(o.why);
  if ((await Git.revParse(dir, "HEAD")) !== stoppedAt) throw new Error("the agent moved HEAD");
  const left = await markersLeft(dir, files);
  if (left !== undefined) throw new Error(`conflict markers are left in ${left}`);
  return `${Trailers.RESOLVED_BY}, ${agent.name}`;
};

/**
 * A provider's refusal after the job's agent has already worked fails the job as any other, so it
 * still counts: only a refusal before any work is the provider's alone.
 */
const afterWork = (e: unknown, worked: boolean): unknown =>
  worked && e instanceof AgentUnavailable ? new Error(`the resolver failed: ${e.message}`) : e;

/** Merges `trunk_sha` into the PR's head, with the agent on its conflicts, once. */
const mergeIn = async (job: Job) => {
  const { spec, dir, events } = job;
  const base = Option.getOrElse(spec.base_ref, () => spec.trunk);
  const branch = spec.head_ref.startsWith("refs/heads/")
    ? spec.head_ref.slice("refs/heads/".length)
    : undefined;
  const message =
    branch === undefined
      ? `Merge ${base}\n\n${Trailers.UPDATED_BY}`
      : `Merge ${base} into ${branch}\n\n${Trailers.UPDATED_BY}`;
  const files = await Git.merge(dir, spec.trunk_sha, message);
  if (files.length === 0) {
    event(events, "base-merged", spec.trunk_sha);
    return;
  }
  const transcript = join(job.out, "transcripts", `merge-${spec.trunk_sha.slice(0, 12)}.jsonl`);
  await Git.commitMerge(dir, message, await resolve(job, files, { _tag: "Merge" }, transcript));
  await verify(spec, dir, "the resolution", events);
};

/** Replays the PR's commits from `step`, with the agent on each that conflicts. */
const replay = async (job: Job, first: Git.RebaseStep) => {
  let step = first;
  let resolvedAny = false;
  while (step._tag === "Conflict") {
    const commitMessage = await Git.commitMessage(job.dir, step.commit);
    const transcript = join(job.out, "transcripts", `${step.commit.slice(0, 12)}.jsonl`);
    const worked = resolvedAny;
    const trailer = await resolve(
      job,
      step.files,
      { _tag: "Replay", commitMessage },
      transcript,
    ).catch((e: unknown) => {
      throw afterWork(e, worked);
    });
    resolvedAny = true;
    step = await Git.continueResolution(job.dir, trailer);
  }
  if (resolvedAny) await verify(job.spec, job.dir, "the resolution", job.events);
};

/**
 * Brings the PR up to date with `trunk_sha`, as `spec.update` asks: replays its commits, or
 * merges the base in. A branch that keeps up by merging already resolves what a replay would
 * conflict in again, commit by commit.
 */
const update = async (job: Job) => {
  const { spec, dir, events } = job;
  const merge =
    spec.update === "merge" ||
    (spec.update === "either" && (await Git.hasMerges(dir, spec.trunk_sha, spec.head_sha)));
  if (merge) return mergeIn(job);
  const step = await Git.rebase(dir, spec.trunk_sha, Option.getOrUndefined(spec.upstream));
  if (
    step._tag === "Conflict" &&
    spec.update === "either" &&
    (await Git.mergesCleanly(dir, spec.trunk_sha, spec.head_sha))
  ) {
    await Git.rebaseAbort(dir);
    event(events, "merging-base", "the rebase conflicts and a merge does not: merging");
    return mergeIn(job);
  }
  return replay(job, step);
};

/**
 * A clone URL as git reads it, with a local path made absolute from where the caller is: git reads
 * a URL with `://`, or a `host:path` with no `/` before its `:`, as remote; any other is a path.
 */
const cloneUrl = (url: string) =>
  url === "" || url.includes("://") || /^[^/]*:/.test(url) ? url : absolute(url);

/**
 * The job, in its checkout `dir`: what it leaves the runner goes in `out`. Each path it is given,
 * `dir`, `out` and a local `clone_url`, is taken from where the caller is, here, before git or a
 * command reads it from another directory.
 */
/**
 * A stack layer over its restack ref, before any work: each ref fetched at the commit its spec
 * names, exactly, and its `upstream` an ancestor of the layer below's branch as pinned, by the
 * Publisher's rule (`Pins`). Else the job ends saying which.
 */
const pinned = async (dir: string, spec: JobSpec, onto: string) => {
  const base = Option.getOrNull(spec.base_ref);
  const local = {
    head: "refs/mergepatrol/head",
    onto: "refs/mergepatrol/onto",
    base: "refs/mergepatrol/base",
  };
  const named: Record<string, string> = {
    [local.head]: spec.head_ref,
    [local.onto]: onto,
    [local.base]: `refs/heads/${base}`,
  };
  const pins = Pins.pinsOf({
    head: spec.head_sha,
    onto: spec.trunk_sha,
    upstream: Option.getOrNull(spec.upstream),
    baseSha: Option.getOrNull(spec.base_sha),
    refs: { head: local.head, onto: local.onto, upstream: base === null ? null : local.base },
  });
  for (const [ref, sha] of pins.at) {
    const at = await Git.revParse(dir, ref);
    if (at !== sha) throw new Error(Pins.moved(named[ref] ?? ref, at, sha));
  }
  if (pins.below !== null && !(await Git.isAncestor(dir, pins.below.upstream, pins.below.baseSha)))
    throw new Error(Pins.notBelow(pins.below.upstream, pins.below.baseSha));
};

export const run = async (spec: JobSpec, dir: string, out: string, events: Array<JobEvent>) => {
  dir = absolute(dir);
  out = absolute(out);
  // What it must refuse is refused before anything is done: no checkout, no connection.
  // The gate adds the fetch's credential; a job given one of its own holds what it never should.
  if (spec.token !== "")
    throw new Error("the job was given a token: the gate adds the fetch's credential");
  const refspecs = [
    Git.refspec(`refs/heads/${spec.trunk}`, `refs/remotes/origin/${spec.trunk}`),
    Git.refspec(spec.head_ref, "refs/mergepatrol/head"),
    ...Option.match(spec.base_ref, {
      onNone: () => [],
      onSome: (b) => [Git.refspec(`refs/heads/${b}`, "refs/mergepatrol/base")],
    }),
    ...Option.match(spec.onto_ref, {
      onNone: () => [],
      onSome: (o) => [Git.refspec(o, "refs/mergepatrol/onto")],
    }),
  ];
  for (const v of [
    spec.clone_url,
    spec.head_sha,
    spec.trunk_sha,
    ...Option.toArray(spec.upstream),
    ...Option.toArray(spec.base_sha),
  ])
    Arg.operand(v);
  await Git.init(dir, cloneUrl(spec.clone_url));
  await Git.fetch(dir, refspecs);
  for (const sha of [spec.head_sha, spec.trunk_sha]) {
    try {
      await Git.revParse(dir, `${sha}^{commit}`);
    } catch {
      throw new Error(`${sha} is gone from GitHub: the branch moved`);
    }
  }
  if (Option.isSome(spec.onto_ref)) await pinned(dir, spec, spec.onto_ref.value);
  await Git.checkoutDetached(dir, spec.head_sha);
  const task = spec.task;
  if (task.type === "review") {
    // A review reads what it returns, not code: it writes `review.json`, and no bundle. Its turns
    // are read before the checks, as the Rust reads them.
    const maxTurns = await reviewTurns(dir, spec, task);
    const checks = await checksFor(spec, dir, events);
    return review({ spec, maxTurns, dir, out, checks, event: (k, m) => event(events, k, m) }, task);
  }
  const job: Job = { spec, dir, out, checks: await checksFor(spec, dir, events), events };
  // An answer returns what the agent said, not code: it writes `answer.md`, and no bundle. Its
  // checks are read first, as the Rust reads them for every task, though it runs none.
  if (task.type === "question")
    return answer({ spec, dir, out, event: (k, m) => event(events, k, m) }, task);
  if (task.type === "fix_checks") {
    const verifying = (what: string) => verify(spec, dir, what, events);
    const said = (kind: string, message: string) => event(events, kind, message);
    await fix({ ...job, event: said, verify: verifying }, task.failures);
    // The bundle holds the fix, on top of the PR's head.
    const head = await Git.revParse(dir, "HEAD");
    await Git.createBundle(dir, join(out, BUNDLE_FILE), head, spec.head_sha);
    event(events, "fixed", head);
    return;
  }
  await update(job);
  if (
    (await Git.revParse(dir, "HEAD^{tree}")) ===
    (await Git.revParse(dir, `${spec.trunk_sha}^{tree}`))
  )
    throw new Error(`nothing is left to merge: its changes are already on ${spec.trunk}`);
  // The bundle holds the commits on top of what the runner already has.
  const head = await Git.revParse(dir, "HEAD");
  await Git.createBundle(dir, join(out, BUNDLE_FILE), head, spec.trunk_sha);
  event(events, "rebased", head);
};

/** Runs the job and writes its result to `out`, however it ends. */
export const runTo = async (spec: JobSpec, out: string) => {
  await mkdir(out, { recursive: true });
  // A checkout of its own, made here: never one an earlier run, or another at once, left.
  const dir = await mkdtemp(join(tmpdir(), "mergepatrol-job-"));
  const events: Array<JobEvent> = [];
  let outcome: JobOutcome;
  try {
    await run(spec, dir, out, events);
    outcome = { type: "done" };
  } catch (e) {
    // Held to the bound its reader holds every string of the result to, and made keepable: a
    // reason can carry a marker value at its own bound, or a run's error, after a prefix. The
    // Rust writes it whole.
    const reason = bounded(e instanceof Error ? e.message : String(e));
    outcome =
      e instanceof AgentTimedOut
        ? { type: "timed_out", reason }
        : e instanceof AgentOverTurns
          ? { type: "over_turns", reason }
          : e instanceof AgentUnavailable
            ? { type: "unavailable", reason }
            : { type: "failed", reason };
  }
  // A checkout it cannot remove changes nothing of how the job ended, as the Rust's: a directory a
  // command left read-only with something in it is a checkout like any other.
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  // As serde_json writes it, pretty.
  await writeFile(join(out, RESULT_FILE), JSON.stringify({ outcome, events }, null, 2));
};
