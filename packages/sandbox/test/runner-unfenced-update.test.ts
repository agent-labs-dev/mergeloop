import { expect, it } from "@effect/vitest";
import type { Pr, Request } from "../src/job.ts";
import * as R from "../src/runner.ts";

it("does not treat elapsed time as proof that a replayed update cannot still land", async () => {
  const request: Request = {
    requesterTag: "queue",
    installationId: 7,
    repoId: 42,
    requesterId: "w1",
    prNumber: 5,
    expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
    task: "rebase",
    agent: true,
    publishMode: "move",
    trunk: "main",
    trunkSha: "7".repeat(40),
    base: null,
    upstream: null,
    ontoRef: null,
    baseSha: null,
    update: "rebase",
    settings: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "medium",
      verify: [],
      settingsUrl: null,
      onPlan: false,
    },
  };
  const pr: Pr = {
    number: 5,
    baseRepoId: 42,
    baseFullName: "o/r",
    headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
    headRepoId: 42,
    headFullName: "o/r",
    headRef: "feat",
    maintainerCanModify: true,
    title: "t",
    body: "",
  };
  let job = R.step(undefined, { _tag: "Start", request, digest: "d", attempt: 1 }, 0).job;
  const feed = (event: R.Event, now = 0) => {
    const out = R.step(job, event, now);
    job = out.job;
    return out.effects;
  };
  feed({ _tag: "LeaseAcquired", attempt: 1 });
  feed({ _tag: "PrRead", pr, attempt: 1 });
  feed({ _tag: "PublisherFetched", attempt: 1, run: 1 });
  const stopping = feed({
    _tag: "Prepared",
    attempt: 1,
    run: 1,
    report: { _tag: "Clean", created: "new" },
  });
  const check = stopping.find((c) => c._tag === "CheckContainer");
  if (check === undefined) throw new Error("no container check");
  feed({
    _tag: "ContainerStatus",
    attempt: check.attempt,
    run: check.run,
    check: check.check,
    running: false,
  });

  // A failed first update is retried shortly before the move's deadline.
  feed({ _tag: "BranchUpdateFailed", attempt: 1, update: 1 });
  const reads = feed({ _tag: "Alarm" }, R.MOVE_MS - 2);
  const read = reads.find((c) => c._tag === "ReadBranch");
  if (read === undefined) throw new Error("no branch read");
  const retry = feed(
    {
      _tag: "BranchRead",
      attempt: 1,
      read: read.read,
      sha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
    },
    R.MOVE_MS - 1,
  ).find((c) => c._tag === "UpdateBranch");
  if (retry === undefined) throw new Error("no update retry");
  expect(R.current(job, retry, R.MOVE_MS - 1)).toBe(true);

  // An eviction replays a command that was sent but not struck from the outbox.
  // Both executions pass the same current() guard and carry the same update number.
  let branch = "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0";
  const pending: Array<typeof retry> = [];
  // As the shell sends it: in the transaction that finds it current, it records the send.
  const send = () => {
    expect(R.current(job, retry, R.MOVE_MS - 1)).toBe(true);
    const recorded = R.sent(retry);
    if (recorded === undefined) throw new Error("an update's send is not recorded");
    feed(recorded, R.MOVE_MS - 1);
    pending.push(retry);
  };
  send();
  send();

  // GitHub refuses the replay for a reason of its own (e.g. permission or policy),
  // while the original execution is still pending. Only that call has answered.
  const refused = pending.pop();
  if (refused === undefined) throw new Error("no replay");
  feed({ _tag: "BranchUpdateFailed", attempt: 1, update: refused.update }, R.MOVE_MS - 1);
  const confirm = feed({ _tag: "Alarm" }, R.MOVE_MS).find((c) => c._tag === "ReadBranch");
  if (confirm === undefined) throw new Error("no confirmation read");
  feed({ _tag: "BranchRead", attempt: 1, read: confirm.read, sha: branch }, R.MOVE_MS + 1);

  // Waiting does not cancel a request GitHub already received.
  // Keep its original execution pending while the runner asks its final read.
  const finalAt = R.MOVE_MS + R.TICK_MS;
  const finalRead = feed({ _tag: "Alarm" }, finalAt).find((c) => c._tag === "ReadBranch");
  if (finalRead === undefined) throw new Error("no final branch read");
  feed({ _tag: "BranchRead", attempt: 1, read: finalRead.read, sha: branch }, finalAt + 1);

  // GitHub then applies the original execution, whose response was never received.
  const original = pending.pop();
  if (original === undefined) throw new Error("no original execution");
  if (branch === original.intent.expectedOld) branch = original.intent.newSha;
  feed({ _tag: "BranchUpdated", attempt: 1, update: original.update }, finalAt + 2);

  expect(branch).toBe("new");
  expect(job?.phase).not.toMatchObject({
    result: { _tag: "Failure", failure: "MoveFailed" },
  });
});
