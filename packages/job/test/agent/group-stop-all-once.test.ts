// Shutdown must consume the same permission to signal that Group.stop consumes.
import { tmpdir } from "node:os";
import { expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Group from "../../src/agent/group.ts";

it("signals a tracked group only once across repeated shutdown requests", async () => {
  const { child, group } = Group.spawn("/bin/sleep", ["30"], {
    cwd: tmpdir(),
    env: {},
    stdin: "ignore",
  });
  const g = Option.getOrThrow(group);
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  Group.track(g);
  const kill = process.kill;
  const signals: Array<string | number | undefined> = [];
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === -g.pid && signal !== 0) signals.push(signal);
    return kill.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    Group.stopAll();
    Group.stopAll();
    await exited;
    await g.proof?.closed;
    expect(signals).toEqual(["SIGKILL"]);
  } finally {
    process.kill = kill;
    await g.proof?.closed;
    Group.untrack(g);
  }
});
