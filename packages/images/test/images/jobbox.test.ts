// The JobBox image, built and run (`test/support/contract.ts` says what is checked, and how).
import { describeImage } from "../support/contract.ts";
import { JOBBOX } from "../support/images.ts";

describeImage({
  spec: JOBBOX,
  memory: "4g",
  // 2.52 GB as built: the Node base 230 MB, the Debian toolchain 396 MB, Go 244 MB, Rust 650 MB,
  // uv 44 MB, bun 107 MB, Claude Code 403 MB, Codex 449 MB.
  maxBytes: 2.7e9,
  fromSetpriv: { USER: "node", LOGNAME: "node", SHELL: "/bin/bash" },
  writable: ["/home/node", "/tmp"],
  mayNotWrite: [
    "/",
    "/etc",
    "/etc/ssl/certs",
    "/usr",
    "/usr/local/bin",
    "/usr/local/share/ca-certificates",
    "/usr/local/go",
    "/usr/local/cargo",
    "/usr/local/cargo/bin",
    "/usr/local/rustup",
    "/opt/mergeloop-cli",
    "/var",
    "/var/tmp",
    "/run/lock",
    "/root",
  ],
  versions: [
    [["claude", "--version"], "2.1.332 (Claude Code)"],
    [["codex", "--version"], "codex-cli 0.172.0"],
    [["node", "--version"], "v24.23.0"],
    [["git", "--version"], "git version 2.39.5"],
    [["go", "version"], "go version go1.27.4 linux/amd64"],
    [["rustc", "--version"], "rustc 1.100.1 (20ddd0171 2026-11-25)"],
    [["python3", "--version"], "Python 3.11.2"],
    [["uv", "--version"], "uv 0.13.12 (x86_64-unknown-linux-musl)"],
    [["bun", "--version"], "1.4.5"],
    [["gcc", "--version"], "gcc (Debian 12.2.0-14+deb12u1) 12.2.0"],
    [["pkg-config", "--version"], "1.8.1"],
    // The job program's process holder runs as Perl, at this path.
    [["/usr/bin/perl", "-e", "print $^V"], "v5.36.0"],
  ],
  says: [],
  // A job it refuses before any checkout: one handed a token of its own, which only the gate adds.
  own: {
    spec: {
      repo: "o/r",
      clone_url: "https://github.com/o/r.git",
      token: "fake-token-not-real",
      head_ref: "refs/heads/pr",
      head_sha: "1111111111111111111111111111111111111111",
      trunk: "main",
      trunk_sha: "2222222222222222222222222222222222222222",
      base_ref: null,
      upstream: null,
      pr_title: "t",
      pr_body: "",
      verify: [],
      resolver: { model: "m", effort: "medium", timeout_secs: 60, max_turns: 5, api: null },
    },
    sends: ["files/result.json"],
    report: {
      outcome: {
        type: "failed",
        reason: "the job was given a token: the gate adds the fetch's credential",
      },
      events: [],
    },
  },
  // Go's standard library ships its sources with their published test keys; GnuTLS compiles its
  // self-test keys in.
  fixtures: ["/usr/local/go/src/", "/usr/lib/x86_64-linux-gnu/libgnutls.so."],
  configEnv: [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "NODE_VERSION=24.23.0",
    "YARN_VERSION=1.22.22",
  ],
  changedPins: [
    [
      "an image digest that is not the tag's",
      "sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34",
      "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    ],
    ["a package version the snapshot does not have", "python3=3.11.2-1+b1", "python3=3.11.2-1+b99"],
    [
      "a signed index other than the one pinned",
      "COPY jobbox/InRelease.sha256 /etc/apt/InRelease.sha256\n",
      "COPY jobbox/InRelease.sha256 /etc/apt/InRelease.sha256\nRUN --network=none sed -i '1s/^./0/' /etc/apt/InRelease.sha256\n",
    ],
    [
      "a CLI whose tarball is not the one the lockfile names",
      "RUN npm ci --ignore-scripts",
      "RUN --network=none sed -i 's|sha512-tvSh6bLv|sha512-AAAAAAAA|' package-lock.json\nRUN npm ci --ignore-scripts",
    ],
    [
      "Claude Code's placeholder left in place of its binary",
      "RUN --network=none node node_modules/@anthropic-ai/claude-code/install.cjs \\\n",
      "RUN --network=none true \\\n",
    ],
  ],
});
