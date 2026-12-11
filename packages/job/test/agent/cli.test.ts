// Running an agent CLI that prints one JSON event a line: `crates/resolver/src/cli.rs`, with
// the runtime hazards Node has that the Rust has not: output far past any buffer, a child left
// holding the pipe, a signal, a CLI that never ends.
import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  read,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Cli from "../../src/agent/cli.ts";

const dir = () => mkdtempSync(join(tmpdir(), "cli-test-"));
const sh = (script: string): Cli.Spawn => ({
  command: "sh",
  args: ["-c", script],
  env: { PATH: process.env.PATH ?? "" },
  cwd: tmpdir(),
});
/** This process's open descriptors, to see a transcript closed. */
const openFds = () => readdirSync("/dev/fd").length;

/**
 * Blocks every thread of libuv's pool on a read of an empty FIFO, until the returned release.
 * Nothing that needs the pool (an asynchronous open, write or close) completes meanwhile.
 */
const holdThreadPool = (): (() => Promise<void>) => {
  const threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
  const fifo = join(dir(), "hold");
  execFileSync("mkfifo", [fifo]);
  const fd = openSync(fifo, constants.O_RDWR);
  let reads = threads;
  const done = new Promise<void>((all) => {
    for (let i = 0; i < threads; i++)
      read(fd, Buffer.alloc(1), 0, 1, null, () => {
        if (--reads === 0) all();
      });
  });
  return async () => {
    writeSync(fd, Buffer.alloc(threads));
    await done;
    closeSync(fd);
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

describe("stream", () => {
  it("hands each JSON line to the run, keeps every line, and ends with the CLI's exit", async () => {
    const d = dir();
    const seen: Array<unknown> = [];
    const ended = await Cli.stream(
      sh(`echo '{"type":"a"}'; echo 'not json'; echo '{"type":"b"}' ; echo oops >&2; exit 3`),
      "fake",
      10_000,
      join(d, "t.jsonl"),
      (e) => {
        seen.push(e);
        return undefined;
      },
    );
    expect(seen).toEqual([{ type: "a" }, { type: "b" }]);
    expect(readFileSync(join(d, "t.jsonl"), "utf8")).toBe('{"type":"a"}\nnot json\n{"type":"b"}\n');
    expect(ended).toEqual({ _tag: "Exited", status: "exit status: 3", stderr: "oops\n" });
  });

  it("a last line with no newline is still read", async () => {
    const seen: Array<unknown> = [];
    await Cli.stream(
      sh(`printf '{"type":"last"}'`),
      "fake",
      10_000,
      join(dir(), "t.jsonl"),
      (e) => {
        seen.push(e);
        return undefined;
      },
    );
    expect(seen).toEqual([{ type: "last" }]);
  });

  it("a run that stops the CLI ends over its turns, and its group is gone", async () => {
    const d = dir();
    const ended = await Cli.stream(
      sh(`sleep 60 & echo $! > ${d}/pid; while true; do echo '{"type":"turn"}'; sleep 0.01; done`),
      "fake",
      10_000,
      join(d, "t.jsonl"),
      (() => {
        let n = 0;
        return () => (++n > 3 ? "fake went over 3 turns" : undefined);
      })(),
    );
    expect(ended).toEqual({ _tag: "OverTurns", why: "fake went over 3 turns" });
    expect(alive(Number(readFileSync(join(d, "pid"), "utf8")))).toBe(false);
  });

  it("a CLI that outlasts its time is stopped, with all it started, and says so", async () => {
    const d = dir();
    // Time enough, under any load, for it to start what it starts and say so first.
    const ended = await Cli.stream(
      sh(`sleep 60 & echo $! > ${d}/pid; exec sleep 60`),
      "fake",
      2_000,
      join(d, "t.jsonl"),
      () => undefined,
    );
    expect(ended).toEqual({ _tag: "TimedOut", why: "fake did not finish in 2s" });
    expect(alive(Number(readFileSync(join(d, "pid"), "utf8")))).toBe(false);
  });

  it("what a CLI leaves running holding its output is read for the drain, then stopped", async () => {
    const d = dir();
    const started = performance.now();
    const ended = await Cli.stream(
      sh(`(sleep 60; echo late) & echo $! > ${d}/pid; echo '{"type":"a"}'; exit 0`),
      "fake",
      30_000,
      join(d, "t.jsonl"),
      () => undefined,
    );
    const took = performance.now() - started;
    expect(ended._tag).toBe("Exited");
    expect(took).toBeGreaterThanOrEqual(Cli.DRAIN_MS - 100);
    expect(took).toBeLessThan(Cli.DRAIN_MS + 5_000);
    expect(alive(Number(readFileSync(join(d, "pid"), "utf8")))).toBe(false);
  });

  it("a CLI killed by a signal ends as it ended, with the signal named", async () => {
    const ended = await Cli.stream(
      sh("kill -TERM $$; sleep 5"),
      "fake",
      10_000,
      join(dir(), "t.jsonl"),
      () => undefined,
    );
    expect(ended).toEqual({ _tag: "Exited", status: "signal: 15 (SIGTERM)", stderr: "" });
  });

  it("output far past any buffer streams through: 64 MiB of events, all kept, memory bounded", async () => {
    const d = dir();
    const line = JSON.stringify({ type: "x", pad: "p".repeat(1_000) });
    let n = 0;
    const before = process.memoryUsage().rss;
    const ended = await Cli.stream(
      sh(`i=0; while [ $i -lt 65536 ]; do echo '${line}'; i=$((i+1)); done`),
      "fake",
      120_000,
      join(d, "t.jsonl"),
      () => {
        n++;
        return undefined;
      },
    );
    expect(ended._tag).toBe("Exited");
    expect(n).toBe(65_536);
    expect(statSync(join(d, "t.jsonl")).size).toBe((line.length + 1) * 65_536);
    expect(process.memoryUsage().rss - before).toBeLessThan(256 * 1024 * 1024);
  }, 180_000);

  it("a line past LINE_MAX is kept in the transcript, cut, and not read as an event", async () => {
    const d = dir();
    const seen: Array<unknown> = [];
    const ended = await Cli.stream(
      sh(`head -c ${Cli.LINE_MAX + 10} /dev/zero | tr '\\0' 'a'; echo; echo '{"type":"after"}'`),
      "fake",
      60_000,
      join(d, "t.jsonl"),
      (e) => {
        seen.push(e);
        return undefined;
      },
    );
    expect(ended._tag).toBe("Exited");
    expect(seen).toEqual([{ type: "after" }]);
    const kept = readFileSync(join(d, "t.jsonl"), "utf8").split("\n");
    expect(kept[0]?.length).toBe(Cli.LINE_MAX);
    expect(kept[1]).toBe('{"type":"after"}');
  }, 60_000);

  it("stderr is drained as it comes, and only its end kept", async () => {
    const ended = await Cli.stream(
      sh(`head -c 5000000 /dev/zero | tr '\\0' 'e' >&2; echo; echo tail-end >&2`),
      "fake",
      60_000,
      join(dir(), "t.jsonl"),
      () => undefined,
    );
    if (ended._tag !== "Exited") throw new Error(ended._tag);
    expect(ended.stderr.length).toBeLessThanOrEqual(Cli.STDERR_MAX);
    expect(ended.stderr.endsWith("tail-end\n")).toBe(true);
  }, 60_000);

  it("a CLI that cannot start is an error, not an ending", async () => {
    await expect(
      Cli.stream(
        { ...sh(""), command: "/no/such/cli" },
        "fake",
        1_000,
        join(dir(), "t.jsonl"),
        () => undefined,
      ),
    ).rejects.toThrow("spawn fake: No such file or directory (os error 2)");
    const notRunnable = join(dir(), "cli");
    writeFileSync(notRunnable, "#!/bin/sh\n");
    await expect(
      Cli.stream(
        { ...sh(""), command: notRunnable },
        "fake",
        1_000,
        join(dir(), "t.jsonl"),
        () => undefined,
      ),
    ).rejects.toThrow("spawn fake: Permission denied (os error 13)");
  });

  it("a CLI that cannot even be spawned is an error, and leaves its transcript closed", async () => {
    const before = openFds();
    for (let i = 0; i < 20; i++) {
      await expect(
        Cli.stream(
          { ...sh(""), args: ["bad\0arg"] },
          "fake",
          1_000,
          join(dir(), "t.jsonl"),
          () => undefined,
        ),
      ).rejects.toThrow("spawn fake");
    }
    expect(openFds()).toBe(before);
  });

  it("a timeout's time reads as Rust's Duration does", () => {
    expect([
      Cli.duration(900_000),
      Cli.duration(1_500),
      Cli.duration(300),
      Cli.duration(0),
    ]).toEqual(["900s", "1.5s", "300ms", "0ns"]);
  });
});

describe("stream, when the transcript is slow or cannot be written", () => {
  it("a transcript that cannot be opened fails the run, and crashes nothing", async () => {
    const d = dir();
    const failed = await Cli.stream(sh("echo '{}'"), "fake", 10_000, d, () => undefined).then(
      () => "resolved",
      (e: Error) => e.message,
    );
    expect(failed).toContain("write the transcript");
  });

  it("a transcript that fails after the CLI has ended still fails the run", async () => {
    // Its failure arrives only as it is closed, after the CLI ended with nothing to say.
    const late = new Writable({
      write: (_chunk, _enc, done) => done(),
      final: (done) => setTimeout(() => done(new Error("disk full")), 200),
    });
    const failed = await Cli.stream(sh("exit 0"), "fake", 10_000, late, () => undefined).then(
      (e) => `resolved: ${JSON.stringify(e)}`,
      (e: Error) => e.message,
    );
    expect(failed).toBe("write the transcript: disk full");
  });

  it("a transcript destroyed without an error still fails the run", async () => {
    const cut = new Writable({ write: (_chunk, _enc, done) => done() });
    const failed = await Cli.stream(sh("echo '{}'; sleep 0.2"), "fake", 10_000, cut, () => {
      cut.destroy();
      return undefined;
    }).then(
      (e) => `resolved: ${JSON.stringify(e)}`,
      (e: Error) => e.message,
    );
    expect(failed).toContain("write the transcript");
  });

  // libuv opens files on its thread pool. Holding every thread makes the race CI lost now and
  // then certain: a CLI that exits at once always beats an open made on the pool.
  it("a transcript that cannot be opened fails the run before the CLI starts, however busy the pool", async () => {
    const release = holdThreadPool();
    try {
      for (let i = 0; i < 300; i++) {
        const d = dir();
        const started = join(d, "started");
        const failed = await Promise.race([
          Cli.stream(sh(`touch ${started}`), "fake", 10_000, d, () => undefined).then(
            () => "resolved",
            (e: Error) => e.message,
          ),
          new Promise<string>((r) => setTimeout(() => r("still running"), 2_000)),
        ]);
        expect(failed).toMatch(/^write the transcript: EISDIR/);
        expect(existsSync(started)).toBe(false);
      }
    } finally {
      await release();
    }
  });

  it("a CLI that exits at once ends its run only once its transcript is written and closed", async () => {
    const d = dir();
    // Enough runs to show a descriptor kept or a transcript not closed; few enough for any load.
    for (let i = 0; i < 50; i++) {
      const before = openFds();
      const t = join(d, `t${i}.jsonl`);
      const ended = await Cli.stream(
        sh(`echo '{"n":${i}}'; echo last`),
        "fake",
        10_000,
        t,
        () => undefined,
      );
      expect(ended._tag).toBe("Exited");
      expect(readFileSync(t, "utf8")).toBe(`{"n":${i}}\nlast\n`);
      expect(openFds()).toBe(before);
    }
  }, 60_000);

  it("a transcript under a file fails the run, saying so", async () => {
    const d = dir();
    writeFileSync(join(d, "a-file"), "");
    const failed = await Cli.stream(
      sh("echo '{}'"),
      "fake",
      10_000,
      join(d, "a-file", "t.jsonl"),
      () => undefined,
    ).then(
      () => "resolved",
      (e: Error) => e.message,
    );
    expect(failed).toMatch(/^write the transcript: E(NOTDIR|EXIST)/);
  });

  it("overlong lines wait for a slow transcript too", async () => {
    let peak = 0;
    const slow = new Writable({
      highWaterMark: 64 * 1024,
      write(_chunk, _enc, done) {
        setTimeout(done, 20);
      },
    });
    const watch = setInterval(() => {
      peak = Math.max(peak, slow.writableLength);
    }, 1);
    const n = Cli.LINE_MAX + 10;
    const ended = await Cli.stream(
      // Three: four would print past `OUTPUT_MAX`.
      sh(`for i in 1 2 3; do head -c ${n} /dev/zero | tr '\\0' 'a'; echo; done`),
      "fake",
      120_000,
      slow,
      () => undefined,
    );
    clearInterval(watch);
    expect(ended._tag).toBe("Exited");
    expect(peak).toBeLessThan(3 * Cli.LINE_MAX);
  }, 180_000);

  it("a transcript that fails to write fails the run and stops the CLI's group", async () => {
    const d = dir();
    const failing = new Writable({
      write(_chunk, _enc, done) {
        done(new Error("no space left on device"));
      },
    });
    const failed = await Cli.stream(
      sh(`sleep 60 & echo $! > ${d}/pid; echo '{}'; sleep 60`),
      "fake",
      10_000,
      failing,
      () => undefined,
    ).then(
      () => "resolved",
      (e: Error) => e.message,
    );
    expect(failed).toBe("write the transcript: no space left on device");
    expect(alive(Number(readFileSync(join(d, "pid"), "utf8")))).toBe(false);
  });

  it("the CLI's output waits while the transcript is behind, with one drain listener at most", async () => {
    let peak = 0;
    let listeners = 0;
    const slow = new Writable({
      highWaterMark: 64 * 1024,
      write(_chunk, _enc, done) {
        setTimeout(done, 1);
      },
    });
    // 12.8 MiB in 200 lines, each a write the slow transcript takes a tick for: past what the
    // transcript may hold behind, in few enough ticks that no load makes it run long.
    const line = JSON.stringify({ type: "x", pad: "p".repeat(64 * 1024) });
    const watch = setInterval(() => {
      peak = Math.max(peak, slow.writableLength);
      listeners = Math.max(listeners, slow.listenerCount("drain"));
    }, 1);
    const ended = await Cli.stream(
      sh(`yes '${line}' | head -n 200`),
      "fake",
      120_000,
      slow,
      () => undefined,
    );
    clearInterval(watch);
    expect(ended._tag).toBe("Exited");
    expect(peak).toBeLessThan(4 * 1024 * 1024);
    expect(listeners).toBeLessThanOrEqual(1);
  }, 180_000);

  it("stderr written after the CLI exits is still read, for the drain", async () => {
    const ended = await Cli.stream(
      sh(`(exec >/dev/null; sleep 0.3; echo late >&2) & echo '{}'; exit 0`),
      "fake",
      10_000,
      join(dir(), "t.jsonl"),
      () => undefined,
    );
    expect(ended).toEqual({ _tag: "Exited", status: "exit status: 0", stderr: "late\n" });
  });

  it("stopAll kills every group a run still has, at once", async () => {
    const d = dir();
    const running = Cli.stream(
      sh(`sleep 60 & echo $! > ${d}/pid; sleep 60`),
      "fake",
      60_000,
      join(d, "t.jsonl"),
      () => undefined,
    );
    for (let i = 0; i < 100 && !existsSync(join(d, "pid")); i++)
      await new Promise((r) => setTimeout(r, 20));
    Cli.stopAll();
    // Killed at once; gone once reaped, which a busy machine may take a while to do.
    const pid = Number(readFileSync(join(d, "pid"), "utf8"));
    for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
    expect(alive(pid)).toBe(false);
    expect((await running)._tag).toBe("Exited");
    // Its waits, and the drain after, are a few seconds on a busy machine.
  }, 30_000);
});

describe("bypassProxy", () => {
  it("adds the model's host to NO_PROXY and no_proxy, after what is there", () => {
    expect(
      Cli.bypassProxy({ NO_PROXY: "a,b" }, "http://models.mergeloop.internal/anthropic"),
    ).toEqual({
      NO_PROXY: "a,b,models.mergeloop.internal",
      no_proxy: "a,b,models.mergeloop.internal",
    });
    expect(Cli.bypassProxy({ no_proxy: "c" }, "http://h:8080/x")).toEqual({
      NO_PROXY: "c,h",
      no_proxy: "c,h",
    });
    expect(Cli.bypassProxy({}, "http://h/x")).toEqual({ NO_PROXY: "h", no_proxy: "h" });
    expect(Cli.bypassProxy({ NO_PROXY: "" }, "http://h/x")).toEqual({
      NO_PROXY: "h",
      no_proxy: "h",
    });
    expect(Cli.bypassProxy({}, "not a url")).toEqual({});
  });
});

describe("what a CLI inherits", () => {
  // The job's image's own environment, as its entrypoint exports it after dropping privileges.
  // Change this with the entrypoint.
  const IMAGE_ENV = [
    "HOME",
    "PATH",
    "RUSTUP_HOME",
    "CARGO_HOME",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE",
    "PIP_CERT",
    "CARGO_HTTP_CAINFO",
    "GIT_SSL_CAINFO",
    "UV_NATIVE_TLS",
  ];
  const listed = new Set<string>(Cli.INHERITED);

  it("everything the image sets for its tools", () => {
    expect(IMAGE_ENV.filter((name) => !listed.has(name))).toEqual([]);
  });

  it("no proxy: the sandbox's egress is the platform's intercept, which no variable routes", () => {
    expect(IMAGE_ENV.filter((name) => /PROXY/i.test(name))).toEqual([]);
  });

  it("git's identity, dates and prompt, the XDG homes, and the package managers' homes", () => {
    const wanted = [
      "GIT_AUTHOR_NAME",
      "GIT_AUTHOR_EMAIL",
      "GIT_AUTHOR_DATE",
      "GIT_COMMITTER_NAME",
      "GIT_COMMITTER_EMAIL",
      "GIT_COMMITTER_DATE",
      "GIT_TERMINAL_PROMPT",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
      "XDG_RUNTIME_DIR",
      "PNPM_HOME",
      "COREPACK_HOME",
      "NPM_CONFIG_CACHE",
      "YARN_CACHE_FOLDER",
      "BUN_INSTALL",
      "PIP_CACHE_DIR",
      "UV_CACHE_DIR",
      "GOPATH",
      "GOCACHE",
      "GOMODCACHE",
    ];
    expect(wanted.filter((name) => !listed.has(name))).toEqual([]);
  });

  it("nothing whose name says it may hold a secret", () => {
    // A proxy URL may carry a user and password; NO_PROXY is only hosts.
    const secret =
      /TOKEN|SECRET|PASSW|ASKPASS|CRED|COOKIE|PROXY|(^|_)(KEY|PASS|AUTH|SESSION|URL|URI)(_|$)|^GIT_CONFIG|^NPM_CONFIG__/i;
    const ok = new Set(["NO_PROXY", "no_proxy"]);
    const caught = [
      "HTTPS_PROXY",
      "http_proxy",
      "GIT_CONFIG_PARAMETERS",
      "GIT_ASKPASS",
      "NPM_TOKEN",
      "NPM_CONFIG__AUTH",
      "AWS_SECRET_ACCESS_KEY",
      "DATABASE_URL",
      "GH_ENTERPRISE_TOKEN",
      "PGPASSWORD",
    ];
    expect(caught.filter((name) => !secret.test(name))).toEqual([]);
    expect(Cli.INHERITED.filter((name) => secret.test(name) && !ok.has(name))).toEqual([]);
  });

  it("keeps the listed variables and drops the rest", () => {
    expect(
      Cli.inherited({
        HOME: "/home/node",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        GIT_TERMINAL_PROMPT: "0",
        XDG_CONFIG_HOME: "/home/node/.config",
        PNPM_HOME: "/home/node/.pnpm",
        HTTPS_PROXY: "http://user:pass@proxy:3128",
        https_proxy: "http://user:pass@proxy:3128",
        GIT_CONFIG_PARAMETERS: "'http.extraheader=Authorization: x'",
        GIT_ASKPASS: "/bin/give-token",
        NPM_TOKEN: "t",
        CODEX_HOME: "/elsewhere",
        UNSET: undefined,
      }),
    ).toStrictEqual({
      HOME: "/home/node",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_TERMINAL_PROMPT: "0",
      XDG_CONFIG_HOME: "/home/node/.config",
      PNPM_HOME: "/home/node/.pnpm",
    });
  });
});
