// A process group, as `crates/resolver/src/group.rs`: its tests ported by name.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Group from "../../src/agent/group.ts";
import { runs as alive } from "../runs.ts";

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
    // None of it can run: a process killed may stay a zombie, still signalled, until PID 1 reaps it.
    expect(Group.alive(g), "the group outlived stop").toBe(false);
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
    // Its every process ends, not by the job program's stop: killed from outside.
    const { g } = await group("echo $$ > pid; exec sleep 60");
    process.kill(-g.pid, "SIGKILL");
    await g.proof?.closed;
    expect(g.proof?.open).toBe(false);
    expect(await signalled(() => Group.stop(g))).toEqual([]);
    Group.track(g);
    expect(await signalled(async () => Group.stopAll())).toEqual([]);
    Group.untrack(g);
  });

  it("keeps no proof of a group once its holder is reaped, whatever it started runs on", async () => {
    // What it started leaves for a session of its own, and the group is killed from outside.
    const { g } = await group(
      "echo $$ > pid; perl -MPOSIX -e 'POSIX::setsid(); sleep 30' & exec sleep 60",
    );
    process.kill(-g.pid, "SIGKILL");
    await g.proof?.closed;
    expect(g.proof?.open).toBe(false);
    // What was killed is gone once the kernel has ended it, as `stop` waits for it.
    for (let i = 0; i < 250 && Group.alive(g); i++) await new Promise((r) => setTimeout(r, 20));
    expect(Group.alive(g)).toBe(false);
  });

  it("waits, signalling nothing, for a group whose proof ended while a process of it lives on", async () => {
    const { g, sleeper } = await group("echo $$ > pid; exec sleep 60");
    // Its holder alone is killed from outside: the proof has ended, the command still runs.
    process.kill(g.pid, "SIGKILL");
    await g.proof?.closed;
    expect(Group.alive(g)).toBe(true);
    setTimeout(() => process.kill(sleeper, "SIGKILL"), 300);
    expect(await signalled(() => Group.stop(g))).toEqual([]);
    // It answered only once none of the group could run.
    expect(Group.alive(g)).toBe(false);
  });

  for (const [why, mode, code] of [
    ["not found", undefined, "ENOENT"],
    ["not to be run", 0o644, "EACCES"],
  ] as const)
    it(`refuses a command ${why}, as a spawn does, and starts nothing`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "group-refused-"));
      if (mode !== undefined)
        writeFileSync(join(dir, "cmd"), "#!/bin/sh\ntouch started\n", { mode });
      expect(() =>
        Group.spawn("cmd", [], { cwd: dir, env: { PATH: dir }, stdin: "ignore" }),
      ).toThrow(expect.objectContaining({ code, syscall: "spawn cmd" }));
      await new Promise((r) => setTimeout(r, 200));
      expect(existsSync(join(dir, "started"))).toBe(false);
    });

  it("gives the command none of the holder's pipe: its status is the holder's to say", async () => {
    const { child, group, exited } = Group.spawn(
      "/bin/sh",
      ["-c", "exec 2>/dev/null; echo forged >&3 && exit 0; exit 9"],
      { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "" }, stdin: "ignore" },
    );
    child.stdout?.resume();
    child.stderr?.resume();
    expect(await exited).toEqual({ code: 9, signal: null });
    await Group.stop(Option.getOrThrow(group));
  });

  it("says a command found but not run exited 127, as a shell says it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "group-unrun-"));
    writeFileSync(join(dir, "cmd"), "#!/nonexistent/interpreter\n", { mode: 0o755 });
    const { child, group, exited } = Group.spawn("cmd", [], {
      cwd: dir,
      env: { PATH: dir },
      stdin: "ignore",
    });
    child.stdout?.resume();
    child.stderr?.resume();
    expect(await exited).toEqual({ code: 127, signal: null });
    await Group.stop(Option.getOrThrow(group));
  });

  it("answers a stop once its holder is reaped: nothing of it is left open", async () => {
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
