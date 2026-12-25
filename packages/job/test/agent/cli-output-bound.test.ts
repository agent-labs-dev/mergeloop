// What a CLI prints is read up to `OUTPUT_MAX` bytes, stdout and stderr together: past it the run
// fails, naming the bound, and nothing past it reaches the transcript.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Cli from "../../src/agent/cli.ts";

/** Writes `chunk` to `fd` until the pipe closes: lines of JSON, or one line that never ends. */
const flood = (fd: 1 | 2, lines: boolean) =>
  `import os\nchunk = ${lines ? `b'{"a":"' + b"x" * 65000 + b'"}\\n'` : `b"x" * 65536`}\nwhile True:\n  try: os.write(${fd}, chunk)\n  except OSError: break`;

describe("a CLI's output", () => {
  for (const [what, fd, lines] of [
    ["stdout, in lines", 1, true],
    ["stdout, in one line past LINE_MAX", 1, false],
    ["stderr", 2, true],
  ] as const)
    it(`fails the run past OUTPUT_MAX on ${what}, with the transcript within it`, async () => {
      const d = mkdtempSync(join(tmpdir(), "cli-bound-"));
      try {
        const transcript = join(d, "transcript.jsonl");
        const ended = await Cli.stream(
          {
            command: "python3",
            args: ["-c", flood(fd, lines)],
            cwd: d,
            env: { PATH: process.env.PATH ?? "" },
          },
          "fake-agent",
          30_000,
          transcript,
          () => undefined,
        );
        expect(ended).toEqual({ _tag: "Failed", why: "fake-agent printed more than 64 MiB" });
        expect(statSync(transcript).size).toBeLessThanOrEqual(Cli.OUTPUT_MAX);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    }, 60_000);

  for (const extra of [0, 1])
    it(`${extra === 0 ? "takes" : "fails"} a run that prints OUTPUT_MAX${extra === 0 ? "" : " and a byte"}`, async () => {
      const d = mkdtempSync(join(tmpdir(), "cli-bound-"));
      try {
        const transcript = join(d, "transcript.jsonl");
        const ended = await Cli.stream(
          {
            command: "python3",
            args: [
              "-c",
              `import os\nb = (b"x" * ${(1 << 20) - 1} + b"\\n") * ${Cli.OUTPUT_MAX >> 20} + b"x" * ${extra}\nv = memoryview(b)\nwhile v:\n  n = os.write(1, v); v = v[n:]`,
            ],
            cwd: d,
            env: { PATH: process.env.PATH ?? "" },
          },
          "fake-agent",
          30_000,
          transcript,
          () => undefined,
        );
        expect(ended._tag).toBe(extra === 0 ? "Exited" : "Failed");
        expect(statSync(transcript).size).toBeLessThanOrEqual(Cli.OUTPUT_MAX);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    }, 60_000);

  it("keeps a last line cut inside a character, its end as U+FFFD", async () => {
    const d = mkdtempSync(join(tmpdir(), "cli-bound-"));
    try {
      const transcript = join(d, "transcript.jsonl");
      const ended = await Cli.stream(
        {
          command: "sh",
          args: ["-c", "printf '{\"a\":1}\\n\\342\\202'"],
          cwd: d,
          env: { PATH: process.env.PATH ?? "" },
        },
        "fake-agent",
        30_000,
        transcript,
        () => undefined,
      );
      expect(ended._tag).toBe("Exited");
      expect(readFileSync(transcript, "utf8")).toBe('{"a":1}\n\ufffd\n');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("fails a run whose transcript would pass OUTPUT_MAX, though it read no more, and parses no line past it", async () => {
    const d = mkdtempSync(join(tmpdir(), "cli-bound-"));
    try {
      const transcript = join(d, "transcript.jsonl");
      let events = 0;
      // Events of 1 MiB filling the transcript to 13 bytes short of its bound, then one of 13 bytes,
      // four of them not UTF-8, each written as three: all read within the bound, the last written
      // past it.
      const first = Cli.OUTPUT_MAX - 13;
      const ended = await Cli.stream(
        {
          command: "python3",
          args: [
            "-c",
            `import os\nline = lambda n: b'{"a":"' + b"x" * (n - 9) + b'"}\\n'\nb = line(${1 << 20}) * ${(Cli.OUTPUT_MAX >> 20) - 1} + line(${(1 << 20) - 13}) + b'{"b":"' + b"\\xff" * 4 + b'"}\\n'\nv = memoryview(b)\nwhile v:\n  v = v[os.write(1, v):]`,
          ],
          cwd: d,
          env: { PATH: process.env.PATH ?? "" },
        },
        "fake-agent",
        30_000,
        transcript,
        () => {
          events++;
          return undefined;
        },
      );
      expect(ended).toEqual({ _tag: "Failed", why: "fake-agent printed more than 64 MiB" });
      expect(events).toBe(Cli.OUTPUT_MAX >> 20);
      expect(statSync(transcript).size).toBe(first);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);

  it("fails a run whose last line, given its newline, would pass OUTPUT_MAX", async () => {
    const d = mkdtempSync(join(tmpdir(), "cli-bound-"));
    try {
      const transcript = join(d, "transcript.jsonl");
      const ended = await Cli.stream(
        {
          command: "python3",
          args: [
            "-c",
            `import os\nb = (b"x" * ${(1 << 20) - 1} + b"\\n") * ${(Cli.OUTPUT_MAX >> 20) - 1} + b"x" * ${1 << 20}\nv = memoryview(b)\nwhile v:\n  v = v[os.write(1, v):]`,
          ],
          cwd: d,
          env: { PATH: process.env.PATH ?? "" },
        },
        "fake-agent",
        30_000,
        transcript,
        () => undefined,
      );
      expect(ended._tag).toBe("Failed");
      expect(statSync(transcript).size).toBe(Cli.OUTPUT_MAX - (1 << 20));
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);
});
