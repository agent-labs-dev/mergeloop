// A child process a test runs, with no clock of its own: it ends when it ends, or when the test
// that started it is given up (its `signal`, which aborts at the test's own timeout). A spawn that
// blocks, or one given a fixed time, makes the result depend on how fast the machine is.
import { execFile } from "node:child_process";

export interface Ran {
  /** The exit code; none when a signal ended it. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** `node` run with `args`, in `cwd`, its output read whole. */
export const node = (
  args: ReadonlyArray<string>,
  options: {
    readonly signal: AbortSignal;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [...args],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        signal: options.signal,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
      },
      (error, stdout, stderr) => {
        if (error !== null && options.signal.aborted) return reject(error);
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ status: code, stdout, stderr });
      },
    );
  });

/** `node` run with `args`, which must exit 0: its output. */
export const nodeOk = async (
  args: ReadonlyArray<string>,
  options: {
    readonly signal: AbortSignal;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<string> => {
  const r = await node(args, options);
  if (r.status !== 0) throw new Error(`node ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
};
