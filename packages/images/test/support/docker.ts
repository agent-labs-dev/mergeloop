// What the image tests do with Docker: build through one builder capped at two CPUs and 4 GiB, run
// each box against a fake mailbox on a network with no way out, and read images back. Every
// container and network made here is named `mergeloop-images-…` and removed when done; the images
// are kept, tagged `mergeloop-images/…`, until `pnpm images:clean`.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/** The package's directory: the build context of every image. */
export const CONTEXT = new URL("../../", import.meta.url).pathname;
export const BUILDER = "mergeloop-images";
/** Cloudflare's containers run on x86-64. */
export const PLATFORM = "linux/amd64";
/** Where the platform puts its CA, in a running container. */
export const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** Where the mailbox is, as the boxes are told it. */
export const MAILBOX_HOST = "job.mergeloop.internal";

export interface Image {
  readonly name: string;
  readonly dockerfile: string;
  readonly tag: string;
  /** The program's user, its home, and its command as PID 1 runs it. */
  readonly user: string;
  readonly home: string;
  readonly pid1: ReadonlyArray<string>;
  /** The memory a run is given, as its container is on the platform. */
  readonly memory: string;
}

export interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `argv` under `nice -n 15`, waiting for it. */
export const sh = (argv: ReadonlyArray<string>, input?: string): Ran => {
  const r = spawnSync("nice", ["-n", "15", ...argv], {
    encoding: "utf8",
    input,
    maxBuffer: 256 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** Runs `argv`, failing with its output if it fails. */
export const must = (argv: ReadonlyArray<string>, input?: string): string => {
  const r = sh(argv, input);
  if (r.status !== 0) throw new Error(`${argv.join(" ")}: ${r.status}\n${r.stderr}${r.stdout}`);
  return r.stdout;
};

/** The builder, made once: two CPUs and 4 GiB, whatever the machine has. */
export const builder = () => {
  if (sh(["docker", "buildx", "inspect", BUILDER]).status === 0) return;
  must([
    "docker",
    "buildx",
    "create",
    "--name",
    BUILDER,
    "--driver",
    "docker-container",
    "--driver-opt",
    "cpu-quota=200000",
    "--driver-opt",
    "cpu-period=100000",
    "--driver-opt",
    "memory=4g",
    "--driver-opt",
    "memory-swap=4g",
  ]);
};

/** Builds `dockerfile` as `tag`: how it went, and how long it took. */
export const build = (
  dockerfile: string,
  tag: string,
  opts: { readonly noCache?: boolean } = {},
): Ran & { readonly seconds: number } => {
  builder();
  const start = Date.now();
  const r = sh([
    "docker",
    "buildx",
    "build",
    "--builder",
    BUILDER,
    "--platform",
    PLATFORM,
    "--progress",
    "plain",
    ...(opts.noCache ? ["--no-cache"] : []),
    "--load",
    "-t",
    tag,
    "-f",
    dockerfile,
    CONTEXT,
  ]);
  return { ...r, seconds: Math.round((Date.now() - start) / 1000) };
};

/** A directory of its own under the system's temporary directory, removed by `done`. */
export const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "mergeloop-images-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

/** A CA certificate made for the test, as the platform's would be mounted. */
export const testCa = () => {
  const s = scratch();
  must([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-subj",
    "/CN=mergeloop-images test CA",
    "-days",
    "1",
    "-keyout",
    join(s.dir, "key.pem"),
    "-out",
    join(s.dir, "ca.crt"),
  ]);
  return {
    path: join(s.dir, "ca.crt"),
    pem: readFileSync(join(s.dir, "ca.crt"), "utf8"),
    done: s.done,
  };
};

/** One request the fake mailbox took. */
export interface Taken {
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

let made = 0;
const fresh = (what: string) => `mergeloop-images-${what}-${process.pid}-${++made}`;

/**
 * Runs `f` with a network that reaches nothing outside it, and a fake mailbox on it at
 * `job.mergeloop.internal` serving `spec`. The mailbox runs from `image`, which has Node.
 */
export const withMailbox = async <A>(
  image: Image,
  spec: unknown,
  f: (m: { readonly network: string; readonly taken: () => Array<Taken> }) => Promise<A> | A,
): Promise<A> => {
  const network = fresh("net");
  const mailbox = fresh("mailbox");
  must(["docker", "network", "create", "--internal", network]);
  try {
    must([
      "docker",
      "run",
      "-d",
      "--name",
      mailbox,
      "--network",
      network,
      "--network-alias",
      MAILBOX_HOST,
      "--platform",
      PLATFORM,
      "--cpus=1",
      "--memory=256m",
      "--entrypoint",
      "node",
      "-e",
      `SPEC=${JSON.stringify(spec)}`,
      "-v",
      `${join(CONTEXT, "test/support/mailbox.mjs")}:/mailbox.mjs:ro`,
      image.tag,
      "/mailbox.mjs",
    ]);
    // Up once it answers on its port.
    for (let i = 0; i < 100; i++) {
      const r = sh([
        "docker",
        "exec",
        mailbox,
        "node",
        "-e",
        "fetch('http://localhost/up').then(()=>process.exit(0),()=>process.exit(1))",
      ]);
      if (r.status === 0) break;
    }
    const taken = () =>
      must(["docker", "logs", mailbox])
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Taken);
    return await f({ network, taken });
  } finally {
    sh(["docker", "rm", "-f", mailbox]);
    sh(["docker", "network", "rm", network]);
  }
};

/** Starts `image` as the platform does, on `network`: its CA mounted unless `ca` is undefined. */
export const startBox = (
  image: Image,
  network: string,
  opts: { readonly ca?: string; readonly env?: Record<string, string> } = {},
) => {
  const name = fresh("box");
  must([
    "docker",
    "run",
    "-d",
    "--name",
    name,
    "--network",
    network,
    "--platform",
    PLATFORM,
    "--cpus=2",
    `--memory=${image.memory}`,
    ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...(opts.ca === undefined ? [] : ["-v", `${opts.ca}:${CA_PATH}:ro`]),
    image.tag,
  ]);
  return {
    name,
    /** Waits for it to stop: its exit status and what it wrote. */
    wait: (): Ran => {
      const status = Number(must(["docker", "wait", name]).trim());
      const logs = sh(["docker", "logs", name]);
      return { status, stdout: logs.stdout, stderr: logs.stderr };
    },
    remove: () => sh(["docker", "rm", "-f", name]),
  };
};

/** Runs `image` once to the end against a mailbox serving `spec`: the box's run and the requests. */
export const runOnce = (
  image: Image,
  spec: unknown,
  opts: { readonly ca?: string; readonly env?: Record<string, string> } = {},
) =>
  withMailbox(image, spec, ({ network, taken }) => {
    const box = startBox(image, network, opts);
    try {
      const ran = box.wait();
      return { ran, taken: taken() };
    } finally {
      box.remove();
    }
  });

/** The report the stub posted as `result.json`. */
export const reportOf = (taken: ReadonlyArray<Taken>) => {
  const r = taken.find((t) => t.url === "/jobs/self/files/result.json");
  if (r === undefined) throw new Error("no report");
  return JSON.parse(r.body) as {
    uid: number;
    gid: number;
    groups: Array<number>;
    status: Record<string, string>;
    env: Record<string, string>;
    above: Array<{ pid: number; cmdline: Array<string> }>;
    writable: Record<string, boolean>;
    caInstalled: boolean;
    ran: Array<{ argv: Array<string>; status: number | null; out: string; err?: string }>;
  };
};

/** The image's size, and each layer's, in bytes, as the image store holds them uncompressed. */
export const sizes = (tag: string) => {
  const total = Number(must(["docker", "image", "inspect", tag, "--format", "{{.Size}}"]).trim());
  const layers = must([
    "docker",
    "history",
    "--no-trunc",
    "--format",
    "{{.Size}}\t{{.CreatedBy}}",
    tag,
  ])
    .trim()
    .split("\n");
  return { total, layers };
};

/** Every regular file in the image's filesystem, with its SHA-256, as sorted lines. */
export const contents = (tag: string) =>
  must([
    "docker",
    "run",
    "--rm",
    "--platform",
    PLATFORM,
    "--network",
    "none",
    "--cpus=2",
    "--memory=1g",
    "--entrypoint",
    "sh",
    tag,
    "-c",
    // Docker writes these into every container it runs: they are the run's, not the image's.
    "find / -xdev -type f ! -path /etc/hostname ! -path /etc/hosts ! -path /etc/resolv.conf -print0 | sort -z | xargs -0 sha256sum",
  ])
    .trim()
    .split("\n");

/** What a credential file is called. */
export const CREDENTIAL_FILES =
  /(^|\/)(\.npmrc|\.netrc|\.git-credentials|\.pypirc|\.credentials\.json|auth\.json|id_(rsa|ecdsa|ed25519)|\.docker\/config\.json|\.aws\/credentials)$/;

/** A token, by its issuer's prefix, anywhere in a file. */
const TOKEN =
  /\b(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|xox[abpr]-[0-9A-Za-z-]{10,}|glpat-[0-9A-Za-z_-]{20})/g;
/**
 * A PEM private key, whole: its header, base64, its footer. Looked for in text files only: TLS and
 * SSH libraries carry the header strings, and the base64 alphabet, in their code.
 */
const PEM_KEY =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{40,}-----END [A-Z ]*PRIVATE KEY-----/;

/** Every regular file under `dir`, by its path from `dir`. */
const walk = function* (dir: string, under = ""): Generator<string> {
  for (const entry of readdirSync(join(dir, under), { withFileTypes: true })) {
    const path = join(under, entry.name);
    if (entry.isDirectory()) yield* walk(dir, path);
    else if (entry.isFile()) yield path;
  }
};

/**
 * Every file in every layer of `tag`, deleted ones included, one layer at a time: the names that
 * are credential files', and each file holding a token or, as text, a private key. A path under
 * one of `fixtures` is a toolchain's own published test data, and is not looked into.
 */
export const scanLayers = (tag: string, fixtures: ReadonlyArray<string> = []) => {
  const s = scratch();
  try {
    const archive = join(s.dir, "image.tar");
    must(["docker", "save", "-o", archive, tag]);
    must(["tar", "-xf", archive, "-C", s.dir, "manifest.json"]);
    const index = JSON.parse(readFileSync(join(s.dir, "manifest.json"), "utf8")) as Array<{
      Layers: Array<string>;
    }>;
    const layers = index[0]?.Layers ?? [];
    const files: Array<string> = [];
    const found: Array<string> = [];
    for (const layer of layers) {
      must(["tar", "-xf", archive, "-C", s.dir, layer]);
      const blob = join(s.dir, layer);
      for (const name of must(["tar", "-tf", blob]).split("\n"))
        if (CREDENTIAL_FILES.test(name)) files.push(`${layer}: ${name}`);
      const fs = join(s.dir, "fs");
      mkdirSync(fs, { recursive: true });
      // Device files and the like are not extracted, as no root: their content is no file's.
      sh(["tar", "-xf", blob, "-C", fs]);
      for (const path of walk(fs)) {
        // A whiteout is an empty marker: how a layer says a file below it was deleted.
        if (basename(path).startsWith(".wh.")) continue;
        if (fixtures.some((f) => `/${path}`.startsWith(f))) continue;
        // Extracted with its own mode, which may not let this user read it.
        chmodSync(join(fs, path), 0o600);
        const bytes = readFileSync(join(fs, path));
        const text = bytes.toString("latin1");
        for (const m of text.matchAll(TOKEN)) found.push(`/${path}: a token ${m[1]?.slice(0, 8)}…`);
        if (!bytes.subarray(0, 8192).includes(0) && PEM_KEY.test(text))
          found.push(`/${path}: a private key`);
      }
      rmSync(fs, { recursive: true, force: true });
      rmSync(blob, { force: true });
    }
    return { layers: layers.length, files, found };
  } finally {
    s.done();
  }
};

/** A copy of `dockerfile` with `from` replaced by `to`, in a scratch directory: built with `build`. */
export const variant = (dockerfile: string, from: string, to: string) => {
  const text = readFileSync(join(CONTEXT, dockerfile), "utf8");
  if (!text.includes(from)) throw new Error(`${dockerfile} has no ${from}`);
  const s = scratch();
  const path = join(s.dir, "Dockerfile");
  writeFileSync(path, text.replace(from, to));
  return { path, done: s.done };
};
