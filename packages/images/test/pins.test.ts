// Every image's inputs are pinned, and its entrypoint agrees with its Dockerfile, read from the files
// alone: no Docker, so CI runs it with the other unit tests. `pnpm test:images` builds and runs the
// images to show the same from inside them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REMOTE, SPECS } from "./support/images.ts";

const CONTEXT = new URL("../", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(CONTEXT, path), "utf8");

/** A Dockerfile's instructions: comments dropped, continued lines joined. */
const instructions = (text: string) =>
  text
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => {
      const [op = "", ...rest] = l.split(/\s+/);
      return { op: op.toUpperCase(), args: rest.join(" ") };
    });

const PINNED = /^[a-z0-9./_-]+(:[A-Za-z0-9._-]+)@sha256:[0-9a-f]{64}$/;
/** What may download, and how: apt from a dated snapshot, or npm from a lockfile. */
const DOWNLOADS = /^(apt-get |npm ci )/;
/** Ways to fetch that bypass the pins. */
const UNPINNED =
  /\b(curl|wget|git clone|pip3? install|cargo install|go install|npm install|npm i |rustup|corepack (install|prepare)|bun (add|install)|uv (pip|tool) install)\b/;

for (const spec of SPECS) {
  const dockerfile = read(spec.dockerfile);
  const steps = instructions(dockerfile);
  const stages = steps
    .filter((s) => s.op === "FROM")
    .map((s) => /\bAS\s+(\S+)$/i.exec(s.args)?.[1])
    .filter((s): s is string => s !== undefined);
  const runs = steps.filter((s) => s.op === "RUN").map((s) => s.args);
  const copies = steps.filter((s) => s.op === "COPY").map((s) => s.args.split(/\s+/));

  describe(`the ${spec.name} image`, () => {
    it("takes every image it starts from or copies from by digest", () => {
      for (const s of steps.filter((s) => s.op === "FROM"))
        expect(s.args.split(/\s+/)[0], s.args).toMatch(PINNED);
      for (const c of copies) {
        const from = c.find((a) => a.startsWith("--from="))?.slice("--from=".length);
        if (from !== undefined && !stages.includes(from)) expect(from).toMatch(PINNED);
      }
    });

    it("downloads only what is pinned, and runs every other step with no network", () => {
      expect(steps.some((s) => s.op === "ADD")).toBe(false);
      for (const run of runs) {
        expect(run, run).not.toMatch(UNPINNED);
        if (!run.startsWith("--network=none ")) expect(run, run).toMatch(DOWNLOADS);
      }
    });

    it("installs each Debian package at its exact version, checked against a dated snapshot", () => {
      for (const run of runs.filter((r) => r.includes("apt-get"))) {
        expect(run).not.toMatch(/allow-unauthenticated|AllowInsecureRepositories|trusted=yes/);
        const install = /apt-get install (.*?)(&&|$)/.exec(run)?.[1] ?? "";
        const packages = install.split(/\s+/).filter((w) => w !== "" && !w.startsWith("-"));
        expect(packages.length, run).toBeGreaterThan(0);
        for (const p of packages) expect(p, run).toMatch(/^[a-z0-9.+-]+=[0-9A-Za-z.+:~-]+$/);
      }
      const sources = copies
        .filter((c) => c.at(-1)?.startsWith("/etc/apt/sources.list.d/"))
        .map((c) => c.at(-2) ?? "");
      expect(sources.length).toBe(runs.some((r) => r.includes("apt-get")) ? 1 : 0);
      for (const file of sources) {
        const uris = [...read(file).matchAll(/^URIs:\s*(\S+)$/gm)].map((m) => m[1]);
        expect(uris.length).toBeGreaterThan(0);
        for (const uri of uris)
          expect(uri).toMatch(/^http:\/\/snapshot\.debian\.org\/archive\/[a-z-]+\/\d{8}T\d{6}Z$/);
        // One instant for the whole archive.
        expect(new Set(uris.map((u) => u?.split("/").at(-1))).size).toBe(1);
        expect(read(file)).toMatch(
          /^Signed-By: \/usr\/share\/keyrings\/debian-archive-keyring\.gpg$/m,
        );
      }
    });

    it("has every file it copies", () => {
      for (const c of copies.filter((c) => !c.some((a) => a.startsWith("--from="))))
        for (const source of c.filter((a) => !a.startsWith("--")).slice(0, -1))
          expect(existsSync(join(CONTEXT, source)), source).toBe(true);
    });

    it("runs its entrypoint, which drops to the program's user and runs the program as stated", () => {
      expect(steps.filter((s) => s.op === "ENTRYPOINT").map((s) => s.args)).toEqual([
        '["/usr/local/bin/entrypoint"]',
      ]);
      // The base image's command, which would be handed to the entrypoint, is cleared.
      expect(steps.filter((s) => s.op === "CMD").map((s) => s.args)).toEqual(["[]"]);
      expect(
        copies.some(
          (c) => c.at(-2) === spec.entrypoint && c.at(-1) === "/usr/local/bin/entrypoint",
        ),
      ).toBe(true);
      expect(copies.some((c) => c.at(-1) === `/usr/local/bin/${spec.program}`)).toBe(true);
      // The user: made here, or the base image's own.
      if (!spec.userFromBase)
        expect(
          runs.some((r) => new RegExp(`useradd .*--create-home.* ${spec.user}( |$)`).test(r)),
        ).toBe(true);
      const entry = read(spec.entrypoint).replace(/\\\n\s*/g, " ");
      expect(entry.split("\n")[0]).toBe("#!/bin/sh");
      expect(entry).toMatch(/^set -eu$/m);
      expect(entry).toContain(
        "cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/",
      );
      expect(entry).toContain(
        `exec setpriv --reuid ${spec.user} --regid ${spec.user} --init-groups --no-new-privs --reset-env -- sh -c`,
      );
      expect(entry).toMatch(new RegExp(`export HOME=${spec.home} `));
      expect(entry).toContain(
        `exec timeout -k 10s ${spec.limit} ${spec.program} --remote ${REMOTE}'`,
      );
    });
  });
}
