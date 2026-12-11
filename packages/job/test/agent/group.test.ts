// A process group, as `crates/resolver/src/group.rs`: its tests ported by name.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Group from "../../src/agent/group.ts";

/** A group of its own, with its proof: `sh` with a `sleep` child, once the child is running. */
const group = async (script = "sleep 60 & echo $! > pid; exec sleep 60") => {
  const dir = mkdtempSync(join(tmpdir(), "group-"));
  const { child, group } = Group.spawn("sh", ["-c", script], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "" },
    stdin: "ignore",
  });
  child.unref();
  for (let i = 0; i < 200 && !existsSync(join(dir, "pid")); i++)
    await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  return {
    child,
    g: Option.getOrThrow(group),
    sleeper: Number(readFileSync(join(dir, "pid"), "utf8")),
  };
};

/** The signals sent to groups while `body` runs: `process.kill`'s to a negative pid. */
const signalled = async (body: () => Promise<unknown>) => {
  const sent: Array<string | number | undefined> = [];
  const kill = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid < 0) sent.push(signal);
    return kill.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    await body();
  } finally {
    process.kill = kill;
  }
  return sent.filter((s) => s !== 0);
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("Group", () => {
  // `no_group_is_led_by_no_process_init_or_a_pid_past_range`
  it("noGroupIsLedByNoProcessInitOrAPidPastRange", () => {
    for (const pid of [0, 1, -5, 2 ** 31, 4_294_967_295, 1.5, Number.NaN]) {
      expect(Group.ledBy(pid), String(pid)).toEqual(Option.none());
    }
    expect(Option.map(Group.ledBy(4242), Group.leader)).toEqual(Option.some(4242));
  });

  // `a_stopped_group_is_gone_when_stop_returns_and_not_waited_on_after`
  it("aStoppedGroupIsGoneWhenStopReturnsAndNotWaitedOnAfter", async () => {
    const { g, sleeper } = await group();
    expect(Group.exists(g)).toBe(true);
    expect(alive(sleeper)).toBe(true);
    const started = performance.now();
    await Group.stop(g);
    expect(Group.exists(g), "the group outlived stop").toBe(false);
    // Not its leader alone: the child it started too.
    expect(alive(sleeper)).toBe(false);
    expect(performance.now() - started).toBeLessThan(Group.STOP_WAIT_MS);
  });

  // `a_process_it_may_not_signal_still_exists`
  it("aProcessItMayNotSignalStillExists", () => {
    // A group only root may signal answers EPERM: it is still there. One gone answers ESRCH.
    const answering = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    const g = Option.getOrThrow(Group.ledBy(4242));
    expect(Group.exists(g, answering("EPERM"))).toBe(true);
    expect(Group.exists(g, answering("ESRCH"))).toBe(false);
    expect(Group.exists(g, () => true)).toBe(true);
  });

  it("a group already gone stops at once", async () => {
    const child = spawn("true", [], { detached: true, stdio: "ignore" });
    await new Promise((resolve) => child.on("exit", resolve));
    const g = Option.getOrThrow(Group.ledBy(child.pid ?? 0));
    const started = performance.now();
    await Group.stop(g);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("signals a group once, under its proof, and never once its proof has ended", async () => {
    const { g } = await group();
    expect(await signalled(() => Group.stop(g))).toEqual(["SIGKILL"]);
    // Stopped: asked again, by any path, it signals nothing.
    expect(await signalled(() => Group.stop(g))).toEqual([]);
    Group.track(g);
    expect(await signalled(async () => Group.stopAll())).toEqual([]);
    Group.untrack(g);
  });

  it("signals nothing to a group that ended between its looks, though its id is free", async () => {
    // Its every process ends, not by the job program's stop: the leader exits, and the rest are
    // killed from outside.
    const { child, g } = await group("echo $$ > pid; exit 0");
    if (child.exitCode === null) await new Promise((r) => child.once("exit", r));
    process.kill(-g.pid, "SIGKILL");
    await g.proof?.closed;
    expect(g.proof?.open).toBe(false);
    expect(await signalled(() => Group.stop(g))).toEqual([]);
    Group.track(g);
    expect(await signalled(async () => Group.stopAll())).toEqual([]);
    Group.untrack(g);
  });

  it("signals a group it has stopped no more, though its proof is still open", async () => {
    const { g } = await group();
    // A proof that stays open past the kill, as one an inherited pipe would keep.
    const held = { ...g, proof: { open: true, closed: g.proof?.closed ?? Promise.resolve() } };
    expect(await signalled(() => Group.stop(held))).toEqual(["SIGKILL"]);
    expect(await signalled(() => Group.stop(held))).toEqual([]);
  });

  it("keeps no proof of a group that has ended, though what it started escaped and runs on", async () => {
    // Its leader starts a process of a session of its own, and exits: the group has ended.
    const { child, g } = await group(
      "echo $$ > pid; perl -MPOSIX -e 'POSIX::setsid(); sleep 30' & sleep 0.1; exit 0",
    );
    if (child.exitCode === null) await new Promise((r) => child.once("exit", r));
    process.kill(-g.pid, "SIGKILL");
    for (let i = 0; i < 100 && Group.exists(g); i++) await new Promise((r) => setTimeout(r, 20));
    expect(Group.exists(g)).toBe(false);
    await Promise.race([g.proof?.closed, new Promise((r) => setTimeout(r, 2_000))]);
    expect(g.proof?.open).toBe(false);
  });

  it("waits, signalling nothing, for a group whose proof ended while a process of it lives on", async () => {
    const { child, g } = await group("echo $$ > pid; exec sleep 60");
    // Its sentinel ends from outside: the proof has ended, its leader still runs.
    const sentinel = Number(
      execFileSync("pgrep", ["-P", String(g.pid)], { encoding: "utf8" })
        .trim()
        .split("\n")[0],
    );
    process.kill(sentinel, "SIGKILL");
    await g.proof?.closed;
    setTimeout(() => process.kill(g.pid, "SIGKILL"), 300);
    expect(await signalled(() => Group.stop(g))).toEqual([]);
    // It answered only once none of the group was left.
    expect(Group.exists(g)).toBe(false);
    expect(child.signalCode ?? "SIGKILL").toBe("SIGKILL");
  });

  it("answers a stop once its sentinel's pipe is closed: nothing of it is left open", async () => {
    const { g } = await group();
    let closed = false;
    void g.proof?.closed.then(() => {
      closed = true;
    });
    await Group.stop(g);
    await Promise.resolve();
    expect(closed).toBe(true);
  });
});
