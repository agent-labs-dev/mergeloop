// The Publisher image, built and run (`test/support/contract.ts` says what is checked, and how).
import { describeImage } from "../support/contract.ts";
import { PUBLISHER } from "../support/images.ts";

const CA = "/etc/ssl/certs/ca-certificates.crt";

describeImage({
  spec: PUBLISHER,
  memory: "2g",
  // 316 MB as built: Debian 79 MB, git and the CA store 110 MB, Node 127 MB.
  maxBytes: 400e6,
  env: {
    HOME: "/home/git",
    USER: "git",
    LOGNAME: "git",
    SHELL: "/usr/sbin/nologin",
    PATH: "/usr/local/bin:/usr/bin",
    NODE_EXTRA_CA_CERTS: CA,
    SSL_CERT_FILE: CA,
    GIT_SSL_CAINFO: CA,
  },
  mayWrite: ["/home/git", "/work", "/tmp"],
  mayNotWrite: [
    "/",
    "/etc",
    "/etc/ssl/certs",
    "/usr",
    "/usr/local/bin",
    "/usr/local/share/ca-certificates",
    "/var",
    "/root",
  ],
  versions: [
    [["git", "--version"], "git version 2.47.3"],
    [["node", "--version"], "v24.23.0"],
  ],
  says: ["fetched"],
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
  ],
});
