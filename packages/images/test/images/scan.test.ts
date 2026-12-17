// The credential scan itself: it finds a token that sits only in a step's history, and one in a
// file a later layer deletes. The probe image is built from a pinned base, with no network; its
// token is made here as the test runs, and is no one's.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { build, scanLayers, scratch, sh } from "../support/docker.ts";

const BASE =
  "debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0";

it("finds a token in a step's history alone, and in a deleted file", async () => {
  const token = `gh${"p"}_${"A1".repeat(18)}`;
  const s = scratch();
  const tag = "mergeloop-images/scan-probe:test";
  try {
    writeFileSync(
      join(s.dir, "Dockerfile"),
      [
        `FROM ${BASE}`,
        `RUN --network=none echo ${token} >/dev/null`,
        `RUN --network=none echo token=${token} >/kept-then-deleted`,
        "RUN --network=none rm /kept-then-deleted",
      ].join("\n"),
    );
    const b = build(join(s.dir, "Dockerfile"), tag, { context: s.dir });
    expect(b.status, b.stderr.slice(-2000)).toBe(0);
    const scan = await scanLayers(tag);
    expect(scan.found.map((f) => f.replace(/ at \d+/, " at N"))).toEqual([
      "the image's config at N: a token ghp_A1A1…",
      "the image's config at N: a token ghp_A1A1…",
      "layer 3 at N (/kept-then-deleted): a token ghp_A1A1…",
    ]);
  } finally {
    sh(["docker", "image", "rm", tag]);
    s.done();
  }
});
