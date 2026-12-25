// Every image's inputs are pinned, and its entrypoint is the one stated, read from the files alone:
// no Docker, so CI runs it with the other unit tests. It allows, rather than forbids: a step with
// the network must be one of the downloads written out below, whole; the apt sources, the pinned
// index files and each entrypoint must be exactly what the image's constants make them.
// `pnpm test:images` builds and runs the images to show the same from inside them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROGRAMS } from "../bundle.ts";
import { entrypointOf, SNAPSHOT, SPECS, type Spec } from "./support/images.ts";

const CONTEXT = fileURLToPath(new URL("../", import.meta.url));
const read = (path: string) => readFileSync(join(CONTEXT, path), "utf8");

/** The only steps that may have the network, by image: each exactly as here, and each once. */
const DOWNLOADS: Record<string, ReadonlyArray<string>> = {
  publisher: [
    "apt-get -o Acquire::Check-Valid-Until=false update && sha256sum --strict --check /etc/apt/InRelease.sha256 && apt-get install -y --no-install-recommends git=1:2.47.3-0+deb13u1 ca-certificates=20250419+deb13u1 && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/cache/ldconfig/aux-cache",
  ],
  jobbox: [
    "npm ci --ignore-scripts --omit=dev --no-audit --no-fund --no-update-notifier",
    "apt-get -o Acquire::Check-Valid-Until=false update && sha256sum --strict --check /etc/apt/InRelease.sha256 && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 ca-certificates=20250419~deb12u2 build-essential=12.9 pkg-config=1.8.1-1 python3=3.11.2-1+b1 python3-pip=23.0.1+dfsg-1 python3-venv=3.11.2-1+b1 && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/log/alternatives.log /var/cache/ldconfig/aux-cache",
  ],
};
/** Every block of a manifest that names packages, the optional ones too. */
const BLOCKS = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"];
/** The only instructions any stage may use. */
const OPS = ["FROM", "WORKDIR", "COPY", "RUN", "ENTRYPOINT", "CMD"];

const KEYRING = "/usr/share/keyrings/debian-archive-keyring.gpg";
const PINNED = /^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

/** What `bundle.ts` builds into this context before an image's build: no file kept here. */
const BUILT = PROGRAMS.map((p) => p.file);

/** Whitespace runs as one space, ends trimmed: how two commands are compared. */
const squeeze = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * A Dockerfile's instructions, by stage: comments dropped, continued lines joined. A heredoc, a
 * backslash followed by spaces before its line's end, a comment ending in a backslash, or a parser
 * directive is refused: each changes which lines are which.
 */
const stagesOf = (text: string) => {
  if (/\\[ \t]+\r?\n/.test(text)) throw new Error("a backslash followed by spaces");
  if (/<</.test(text)) throw new Error("a heredoc");
  if (/^[ \t]*#.*\\[ \t]*\r?$/m.test(text)) throw new Error("a comment ending in a backslash");
  if (/^[ \t]*#[ \t]*[a-z]+[ \t]*=/im.test(text)) throw new Error("a parser directive");
  const steps = text
    .replace(/\\\r?\n/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => {
      const [op = "", ...rest] = l.split(/\s+/);
      return { op: op.toUpperCase(), args: squeeze(rest.join(" ")) };
    });
  const stages: Array<Array<{ op: string; args: string }>> = [];
  for (const s of steps) {
    if (s.op === "FROM") stages.push([]);
    stages.at(-1)?.push(s);
  }
  return stages;
};

/** The apt sources' stanzas, each as its keys and values, comments dropped. */
const stanzasOf = (text: string) =>
  text
    .split("\n")
    .filter((l) => !l.startsWith("#"))
    .join("\n")
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block !== "")
    .map((block) =>
      block.split("\n").map((line) => {
        const at = line.indexOf(":");
        return [line.slice(0, at), line.slice(at + 1).trim()] as const;
      }),
    );

/**
 * A shell script, comments and blank lines dropped, continued lines joined, spaces squeezed. A
 * comment ending in a backslash is refused: the shell ends the comment there, and runs the next line.
 */
const scriptOf = (text: string) => {
  if (/^[ \t]*#.*\\[ \t]*\r?$/m.test(text)) throw new Error("a comment ending in a backslash");
  return text
    .replace(/\\\r?\n/g, " ")
    .split("\n")
    .filter((l, i) => i === 0 || !l.trim().startsWith("#"))
    .map(squeeze)
    .filter((l) => l !== "")
    .join("\n");
};

const describeSpec = (spec: Spec) => {
  const text = read(spec.dockerfile);
  describe(`the ${spec.name} image`, () => {
    it("has no step whose lines are hidden from what follows", () => {
      expect(() => stagesOf(text)).not.toThrow();
    });

    // Refused above, the rest has nothing to read.
    const stages = (() => {
      try {
        return stagesOf(text);
      } catch {
        return [];
      }
    })();
    const all = stages.flat();
    const final = stages.at(-1) ?? [];
    const names = stages.map((s) => /\bAS\s+(\S+)$/i.exec(s[0]?.args ?? "")?.[1]);
    const copies = all.filter((s) => s.op === "COPY").map((s) => s.args.split(" "));

    it("takes every image it starts from or copies from by digest", () => {
      for (const s of all.filter((s) => s.op === "FROM"))
        expect(s.args.split(" ")[0], s.args).toMatch(PINNED);
      for (const c of copies) {
        const from = c.find((a) => a.startsWith("--from="))?.slice("--from=".length);
        if (from !== undefined && !names.includes(from)) expect(from).toMatch(PINNED);
      }
    });

    it("uses no instruction but these, in any stage", () => {
      for (const s of all) expect(OPS, `${s.op} ${s.args}`).toContain(s.op);
    });

    it("has the network only in the downloads stated for it, each exactly as stated", () => {
      const networked = all
        .filter((s) => s.op === "RUN" && !s.args.startsWith("--network=none "))
        .map((s) => s.args);
      expect(networked).toEqual(DOWNLOADS[spec.name]);
      // No flag on a step but the one that takes its network away.
      for (const s of all.filter((s) => s.op === "RUN"))
        expect(s.args.match(/^(--\S+ )*/)?.[0].trim(), s.args).toMatch(/^(--network=none)?$/);
    });

    it("takes Debian from one snapshot, signed, and the snapshot's index files by hash", () => {
      const stanzas = stanzasOf(read(spec.sources));
      expect(stanzas.length).toBe(spec.suites.length);
      for (const [i, stanza] of stanzas.entries()) {
        const [archive, suites] = spec.suites[i] ?? [];
        // A closed set of keys, each with its one value: no `Trusted`, one URI, the keyring.
        expect(Object.fromEntries(stanza)).toEqual({
          Types: "deb",
          URIs: `http://snapshot.debian.org/archive/${archive}/${SNAPSHOT}`,
          Suites: suites,
          Components: "main",
          "Signed-By": KEYRING,
        });
        expect(stanza.length).toBe(5);
      }
      const pins = read(spec.sources.replace(/debian\.sources$/, "InRelease.sha256"))
        .trim()
        .split("\n")
        .map((l) => l.split("  "));
      const indexes = spec.suites.flatMap(([archive, suites]) =>
        suites
          .split(" ")
          .map(
            (suite) =>
              `/var/lib/apt/lists/snapshot.debian.org_archive_${archive}_${SNAPSHOT}_dists_${suite}_InRelease`,
          ),
      );
      expect(pins.map(([, path]) => path)).toEqual(indexes);
      for (const [hash] of pins) expect(hash).toMatch(/^[0-9a-f]{64}$/);
      // Both in place, over the base image's own sources, before the step that downloads.
      const at = (args: string) => final.findIndex((s) => s.op === "COPY" && s.args === args);
      const apt = final.findIndex((s) => s.op === "RUN" && s.args.startsWith("apt-get "));
      const sources = at(`${spec.sources} /etc/apt/sources.list.d/debian.sources`);
      const hashes = at(
        `${spec.sources.replace(/debian\.sources$/, "InRelease.sha256")} /etc/apt/InRelease.sha256`,
      );
      expect(sources).toBeGreaterThanOrEqual(0);
      expect(hashes).toBeGreaterThanOrEqual(0);
      expect(sources).toBeLessThan(apt);
      expect(hashes).toBeLessThan(apt);
    });

    it("installs npm packages only from a lockfile whose every package is the manifest's, by checksum", () => {
      const locks = copies.flatMap((c) => c.filter((a) => a.endsWith("package-lock.json")));
      expect(locks.length).toBe(
        (DOWNLOADS[spec.name] ?? []).filter((d) => d.startsWith("npm ci ")).length,
      );
      for (const lock of locks) {
        const manifest = JSON.parse(
          read(lock.replace(/package-lock\.json$/, "package.json")),
        ) as Record<string, unknown>;
        // No script of its own, and every package it names at an exact version.
        expect(manifest.scripts).toBeUndefined();
        const named: Record<string, string> = {};
        for (const block of BLOCKS)
          for (const [name, version] of Object.entries(
            (manifest[block] ?? {}) as Record<string, string>,
          )) {
            expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
            named[name] = version;
          }
        expect(Object.keys(named).length).toBeGreaterThan(0);
        const l = JSON.parse(read(lock)) as {
          lockfileVersion: number;
          packages: Record<string, { version?: string; resolved?: string; integrity?: string }>;
        };
        expect(l.lockfileVersion).toBe(3);
        // The lockfile holds each at the manifest's version.
        for (const [name, version] of Object.entries(named))
          expect(l.packages[`node_modules/${name}`]?.version, name).toBe(version);
        const entries = Object.entries(l.packages).filter(([k]) => k !== "");
        for (const [path, p] of entries) {
          expect(p.resolved, path).toMatch(/^https:\/\/registry\.npmjs\.org\//);
          // A whole SHA-512: 64 bytes, as base64.
          expect(p.integrity, path).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
        }
      }
    });

    it("has every file it copies", () => {
      for (const c of copies.filter((c) => !c.some((a) => a.startsWith("--from="))))
        for (const source of c.filter((a) => !a.startsWith("--")).slice(0, -1))
          if (!BUILT.includes(source)) expect(existsSync(join(CONTEXT, source)), source).toBe(true);
    });

    it("ends in a stage that runs its entrypoint as root, with no command", () => {
      const of = (op: string) => final.filter((s) => s.op === op).map((s) => s.args);
      expect(of("ENTRYPOINT")).toEqual(['["/usr/local/bin/entrypoint"]']);
      expect(of("CMD")).toEqual(["[]"]);
      // The entrypoint and the program, executable.
      expect(of("COPY")).toContain(`--chmod=0755 ${spec.entrypoint} /usr/local/bin/entrypoint`);
      // The program: one file `bundle.ts` builds from the repository. The stub is the tests' alone.
      expect(BUILT).toContain(spec.source);
      expect(of("COPY")).toContain(`--chmod=0755 ${spec.source} /usr/local/bin/${spec.program}`);
      if (!spec.userFromBase)
        expect(
          of("RUN").some((r) =>
            r.startsWith(
              `--network=none useradd --create-home --uid 1000 --user-group --shell /usr/sbin/nologin ${spec.user} `,
            ),
          ),
        ).toBe(true);
    });

    it("has the entrypoint its constants make, whole", () => {
      expect(scriptOf(read(spec.entrypoint))).toBe(scriptOf(entrypointOf(spec)));
    });
  });
};

for (const spec of SPECS) describeSpec(spec);

/** The manifests whose packages `bundle.ts` builds into the programs, and what it builds with. */
const BUNDLED = ["../images", "../publisher", "../job", "../protocol", "../core"];

describe("what the programs are built from", () => {
  it("names the bundler and every package the programs carry at one version each, never a range", () => {
    const exact = /^\d+\.\d+\.\d+$/;
    const manifest = (dir: string) =>
      JSON.parse(read(join(dir, "package.json"))) as Record<string, Record<string, string>>;
    expect(manifest(".").devDependencies?.rolldown, "rolldown").toMatch(exact);
    for (const dir of BUNDLED)
      for (const [name, version] of Object.entries(manifest(dir).dependencies ?? {}))
        if (!version.startsWith("workspace:")) expect(version, `${dir} ${name}`).toMatch(exact);
    expect(manifest("../publisher").dependencies?.effect).toMatch(exact);
  });
});
