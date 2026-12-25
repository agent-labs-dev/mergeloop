// The Publisher image, built and run (`test/support/contract.ts` says what is checked, and how).
import { describeImage } from "../support/contract.ts";
import { PUBLISHER } from "../support/images.ts";

describeImage({
  spec: PUBLISHER,
  memory: "2g",
  // 316 MB as built: Debian 79 MB, git and the CA store 110 MB, Node 127 MB.
  maxBytes: 400e6,
  fromSetpriv: {
    USER: "git",
    LOGNAME: "git",
    SHELL: "/usr/sbin/nologin",
    PATH: "/usr/local/bin:/usr/bin",
  },
  writable: ["/home/git", "/work", "/tmp"],
  mayNotWrite: [
    "/",
    "/etc",
    "/etc/ssl/certs",
    "/usr",
    "/usr/local/bin",
    "/usr/local/share/ca-certificates",
    "/var",
    "/var/tmp",
    "/run/lock",
    "/root",
  ],
  versions: [
    [["git", "--version"], "git version 2.47.3"],
    [["node", "--version"], "v24.23.0"],
    // The program's process holder runs as Perl, at this path.
    [["/usr/bin/perl", "-e", "print $^V"], "v5.40.1"],
  ],
  says: ["fetched"],
  // A spec it refuses before any fetch: one of a phase it does not have. It says why, and ends
  // with no report: the runner reads a Publisher gone before its fetch as a boot that failed.
  own: {
    spec: { phase: "rebuilding" },
    sends: [],
    status: 1,
    says: "mergeloop-publisher: the spec: the spec's phase",
    // Debian's rehash of the CA store, as the entrypoint installs the platform's CA.
    entrypointSays: [
      "rehash: warning: skipping ca-certificates.crt, it does not contain exactly one certificate or CRL",
    ],
  },
  // GnuTLS's self-test keys, compiled into the library.
  fixtures: ["/usr/lib/x86_64-linux-gnu/libgnutls.so."],
  configEnv: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"],
  changedPins: [
    [
      "an image digest that is not the tag's",
      "sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0",
      "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    ],
    [
      "a package version the snapshot does not have",
      "git=1:2.47.3-0+deb13u1",
      "git=1:2.47.3-0+deb13u99",
    ],
    [
      "a signed index other than the one pinned",
      "COPY publisher/InRelease.sha256 /etc/apt/InRelease.sha256\n",
      "COPY publisher/InRelease.sha256 /etc/apt/InRelease.sha256\nRUN --network=none sed -i '1s/^./0/' /etc/apt/InRelease.sha256\n",
    ],
  ],
});
