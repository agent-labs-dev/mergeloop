// The images, as their Dockerfiles and entrypoints must state them. The structural test builds the
// expected files from these; the image tests run the images against them.

export interface Spec {
  readonly name: string;
  readonly dockerfile: string;
  readonly entrypoint: string;
  /** The apt sources the image copies over the base image's own, and their suites, by stanza. */
  readonly sources: string;
  readonly suites: ReadonlyArray<readonly [string, string]>;
  /** The program's user, and whether the base image already has it. */
  readonly user: string;
  readonly userFromBase: boolean;
  readonly home: string;
  /** What the entrypoint exports for the program, in order. */
  readonly exports: ReadonlyArray<readonly [string, string]>;
  /** The program, as installed under `/usr/local/bin`, and its hard time limit. */
  readonly program: string;
  readonly limit: string;
  /** The file the image copies in as its program: the stub, or one `bundle.ts` builds. */
  readonly source: string;
}

/** Where the platform puts its CA, where the entrypoint installs it, and the store it joins. */
export const CA_FILE = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
export const CA_INSTALLED = "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt";
export const CA_STORE = "/etc/ssl/certs/ca-certificates.crt";

/** The one instant of the Debian archive every image's packages come from. */
export const SNAPSHOT = "20261208T000000Z";

export const PUBLISHER: Spec = {
  name: "publisher",
  dockerfile: "publisher/Dockerfile",
  entrypoint: "publisher/entrypoint.sh",
  sources: "publisher/debian.sources",
  suites: [
    ["debian", "trixie trixie-updates"],
    ["debian-security", "trixie-security"],
  ],
  user: "git",
  userFromBase: false,
  home: "/home/git",
  exports: [
    ["HOME", "/home/git"],
    ["NODE_EXTRA_CA_CERTS", CA_STORE],
    ["SSL_CERT_FILE", CA_STORE],
    ["GIT_SSL_CAINFO", CA_STORE],
  ],
  program: "mergeloop-publisher",
  limit: "25m",
  source: "publisher/program/mergeloop-publisher.mjs",
};

/** The job's own box: its program runs as the base image's `node`. */
export const JOBBOX: Spec = {
  name: "jobbox",
  dockerfile: "jobbox/Dockerfile",
  entrypoint: "jobbox/entrypoint.sh",
  sources: "jobbox/debian.sources",
  suites: [
    ["debian", "bookworm bookworm-updates"],
    ["debian-security", "bookworm-security"],
  ],
  user: "node",
  userFromBase: true,
  home: "/home/node",
  exports: [
    ["HOME", "/home/node"],
    // The one directory on it the program may write comes last.
    [
      "PATH",
      "/usr/local/cargo/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin:/home/node/go/bin",
    ],
    ["RUSTUP_HOME", "/usr/local/rustup"],
    ["CARGO_HOME", "/home/node/.cargo"],
    ["NODE_EXTRA_CA_CERTS", CA_STORE],
    ["SSL_CERT_FILE", CA_STORE],
    ["REQUESTS_CA_BUNDLE", CA_STORE],
    ["PIP_CERT", CA_STORE],
    ["CARGO_HTTP_CAINFO", CA_STORE],
    ["GIT_SSL_CAINFO", CA_STORE],
    ["UV_NATIVE_TLS", "1"],
  ],
  program: "mergeloop-job",
  limit: "47m",
  source: "jobbox/program/mergeloop-job.mjs",
};

export const SPECS: ReadonlyArray<Spec> = [PUBLISHER, JOBBOX];

/** Where every box is told its mailbox is. */
export const REMOTE = "http://job.mergeloop.internal/jobs/self";

/** The entrypoint every image runs, built from its spec: comments aside, its text is this. */
export const entrypointOf = (spec: Spec) =>
  [
    "#!/bin/sh",
    "set -eu",
    `openssl x509 -in ${CA_FILE} -out ${CA_INSTALLED}`,
    `chmod 0644 ${CA_INSTALLED}`,
    "update-ca-certificates >/dev/null",
    `openssl verify -partial_chain -CAfile ${CA_STORE} ${CA_INSTALLED} >/dev/null`,
    "unset TERM",
    `exec setpriv --reuid ${spec.user} --regid ${spec.user} --init-groups --inh-caps=-all --no-new-privs --reset-env -- sh -c '`,
    `export ${spec.exports.map(([k, v]) => `${k}=${v}`).join(" ")}`,
    `exec timeout -k 10s ${spec.limit} ${spec.program} --remote ${REMOTE}'`,
  ].join("\n");
