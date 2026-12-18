// What the image tests do with Docker: build through one builder capped at two CPUs and 4 GiB, run
// each box against a fake mailbox on a network with no way out, and read images back. Every
// container and network made here is named `mergeloop-images-…` and removed when done; the images
// are kept, tagged `mergeloop-images/…`, until `pnpm images:clean`.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  createReadStream,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

/** The package's directory: the build context of every image. */
export const CONTEXT = fileURLToPath(new URL("../../", import.meta.url));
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
  opts: { readonly noCache?: boolean; readonly context?: string } = {},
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
    opts.context ?? CONTEXT,
  ]);
  return { ...r, seconds: Math.round((Date.now() - start) / 1000) };
};

/**
 * `base`, an image built here, with `files` (each a path in this context and where it goes)
 * copied over it, as `tag`: a test's own layer, never one an image ships. Docker's own builder
 * makes it, which sees the images built here; the layer only copies, so it has no network.
 */
export const layer = (
  base: string,
  files: ReadonlyArray<readonly [string, string]>,
  tag: string,
): Ran & { readonly seconds: number } => {
  const s = scratch();
  try {
    const dockerfile = join(s.dir, "Dockerfile");
    writeFileSync(
      dockerfile,
      [`FROM ${base}`, ...files.map(([from, to]) => `COPY --chmod=0755 ${from} ${to}`), ""].join(
        "\n",
      ),
    );
    const start = Date.now();
    const r = sh([
      "docker",
      "build",
      "--network",
      "none",
      "--platform",
      PLATFORM,
      "--progress",
      "plain",
      "-t",
      tag,
      "-f",
      dockerfile,
      CONTEXT,
    ]);
    return { ...r, seconds: Math.round((Date.now() - start) / 1000) };
  } finally {
    s.done();
  }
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
/** A spec the fake mailbox never answers: the program waits on it until it is stopped. */
export const HELD = Symbol("the spec held");

export const withMailbox = async <A>(
  image: Image,
  spec: unknown | typeof HELD,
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
      spec === HELD ? "SPEC_HELD=1" : `SPEC=${JSON.stringify(spec)}`,
      "-v",
      `${join(CONTEXT, "test/support/mailbox.mjs")}:/mailbox.mjs:ro`,
      image.tag,
      "/mailbox.mjs",
    ]);
    // Up once it answers on its port; a mailbox that never comes up is the test's failure.
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      const r = sh([
        "docker",
        "exec",
        mailbox,
        "node",
        "-e",
        "fetch('http://localhost/up').then(()=>process.exit(0),()=>process.exit(1))",
      ]);
      up = r.status === 0;
    }
    if (!up)
      throw new Error(`the fake mailbox never came up:\n${sh(["docker", "logs", mailbox]).stderr}`);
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

/** A token, by its issuer's prefix. */
const TOKEN =
  /\b(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|xox[abpr]-[0-9A-Za-z-]{10,}|glpat-[0-9A-Za-z_-]{20})/g;
/** A PEM private key, whole: header, base64, footer; its newlines raw or, in JSON, escaped. */
const PEM_KEY =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\r?\n|\\r\\n|\\n)[A-Za-z0-9+/=\r\n\\]{40,}-----END [A-Z ]*PRIVATE KEY-----/g;
/** Bytes carried from one chunk into the next, so a match across their boundary is still whole. */
const OVERLAP = 1 << 16;

/** GNU tar from a pinned Debian, run with no network on `dir`: no archive is read on the host. */
const tarIn = (dir: string, args: ReadonlyArray<string>) =>
  must([
    "docker",
    "run",
    "--rm",
    "--network",
    "none",
    "--cpus=2",
    "--memory=1g",
    "-v",
    `${dir}:/s`,
    "debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0",
    "tar",
    ...args,
  ]);

/**
 * Each token or private key in the blob at `path`, gunzipped if it is gzip, with its offset in
 * those bytes: read as a stream, in bounded chunks, with no format parsed.
 */
async function* hitsIn(path: string) {
  const magic = Buffer.alloc(2);
  const fd = openSync(path, "r");
  readSync(fd, magic, 0, 2, 0);
  closeSync(fd);
  if (magic.equals(Buffer.from([0x28, 0xb5])))
    throw new Error(`${path}: zstd, which this cannot read`);
  const raw = createReadStream(path, { highWaterMark: 1 << 20 });
  const bytes =
    magic[0] === 0x1f && magic[1] === 0x8b ? raw.pipe(createGunzip({ chunkSize: 1 << 20 })) : raw;
  let carried = "";
  let base = 0;
  const after = new Map<RegExp, number>([
    [TOKEN, 0],
    [PEM_KEY, 0],
  ]);
  for await (const chunk of bytes) {
    const text = carried + (chunk as Buffer).toString("latin1");
    for (const [pattern, from] of after)
      for (const m of text.matchAll(pattern)) {
        // A match the last chunk ended inside starts where it did: it is told once.
        const offset = base + m.index;
        if (offset < from) continue;
        after.set(pattern, offset + 1);
        yield {
          offset,
          what: pattern === TOKEN ? `a token ${m[1]?.slice(0, 8)}…` : "a private key",
        };
      }
    carried = text.slice(-OVERLAP);
    base += text.length - carried.length;
  }
}

/**
 * Every token or private key in `tag`'s layers, deleted files included, and in its config (its
 * environment, labels and the history of every step), by layer and offset. A hit in a layer is
 * named by the file it is in, listed by tar; one under `fixtures` is a toolchain's own published
 * test data, and is not told.
 */
export const scanLayers = async (tag: string, fixtures: ReadonlyArray<string> = []) => {
  const s = scratch();
  try {
    must(["docker", "save", "-o", join(s.dir, "image.tar"), tag]);
    tarIn(s.dir, ["-xf", "/s/image.tar", "-C", "/s"]);
    rmSync(join(s.dir, "image.tar"));
    const index = JSON.parse(readFileSync(join(s.dir, "manifest.json"), "utf8")) as Array<{
      Config: string;
      Layers: Array<string>;
    }>;
    const { Config: config = "", Layers: layers = [] } = index[0] ?? {};
    const found: Array<string> = [];
    for await (const h of hitsIn(join(s.dir, config)))
      found.push(`the image's config at ${h.offset}: ${h.what}`);
    const history = (
      JSON.parse(readFileSync(join(s.dir, config), "utf8")) as { history?: Array<unknown> }
    ).history;
    for (const [n, layer] of layers.entries()) {
      let headers: Array<{ block: number; path: string }> | undefined;
      for await (const h of hitsIn(join(s.dir, layer))) {
        // `-R` gives each entry's header block: a hit is in the last entry that starts before it.
        headers ??= tarIn(s.dir, ["-tRf", `/s/${layer}`])
          .split("\n")
          .flatMap((l) => {
            const m = /^block (\d+): (.*)$/.exec(l);
            return m ? [{ block: Number(m[1]), path: `/${m[2]?.replace(/^\.?\//, "")}` }] : [];
          });
        const path = headers.findLast((e) => e.block * 512 <= h.offset)?.path ?? "?";
        if (fixtures.some((f) => path.startsWith(f))) continue;
        found.push(`layer ${n + 1} at ${h.offset} (${path}): ${h.what}`);
      }
    }
    return { layers: layers.length, history: history?.length ?? 0, found };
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
