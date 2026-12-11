// A process group, as `crates/resolver/src/group.rs`: its tests ported by name.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Group from "../../src/agent/group.ts";

/** A group of its own: `sh` with a `sleep` child, once the child is running. */
const group = async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "group-")), "pid");
  const child = spawn("sh", ["-c", `sleep 60 & echo $! > ${pidFile}; sleep 60`], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  return {
    g: Option.getOrThrow(Group.ledBy(child.pid ?? 0)),
    sleeper: Number(readFileSync(pidFile, "utf8")),
  };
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
});
