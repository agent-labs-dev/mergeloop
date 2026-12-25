# Images

The container images the job sandbox runs, built from this directory:

| Image     | Dockerfile             | What it is                                                                                                                                                                                                                                                          |
| --------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JobBox    | `jobbox/Dockerfile`    | Node 24 on Debian bookworm with the agent CLIs (Claude Code 2.1.332, Codex 0.172.0) and the toolchains a PR's commands use: git, a C toolchain, pkg-config, Python 3.11, Go 1.27, Rust 1.100, uv and bun. Runs one job's program, as `node`, against the PR's code. |
| Publisher | `publisher/Dockerfile` | Debian trixie with git 2.47 and Node 24. Imports a job's bundle, checks it and creates its commits, as `git`, under `/work`.                                                                                                                                        |

Each image runs its program, one file of Node that `bundle.ts` builds from the repository
(`pnpm --filter @mergeloop/images bundle`): the JobBox the job program, `mergeloop-job`, into
`jobbox/program/`; the Publisher its program, `mergeloop-publisher`, into `publisher/program/`.
Git ignores both. **Make them before any `docker build` of either image.** The build copies
whatever file is there: a stale one is an image whose program is not the repository's, and none
fails the build. The images' own tests make them before they build.

The stub (`stub/stub.mjs`) does what a real program does with its mailbox, and reports what it was
handed, so the tests check each image's contract from inside a running container, with the stub
copied over the image's program in a layer of the tests' own; and each image's own program is run
as well.

## What each image holds to

- **Pinned inputs.** Every image it starts from or copies from by digest. Every Debian package from a
  dated snapshot of the archive, whose signed index files are themselves pinned by SHA-256
  (`InRelease.sha256`), so no older signed index can stand in and every package, those pulled in
  included, is the one that index names; the packages asked for at exact versions too. Every npm
  package from a lockfile that holds its checksum (`jobbox/cli`), installed with no script run while
  the network is there. A build with a changed upstream fails rather than changes.
- **No network after the downloads.** The downloads are the pinned ones above; every other step runs
  with `--network=none`.
- **The entrypoint.** PID 1 starts as root. It runs nothing unless the platform's CA (it exists only
  once the container runs) is a certificate: it installs the certificate it parsed, the file's first
  and only that, readable (`0644`, whatever the mount's mode), and checks the system's store took it. Then, in one exec chain, it drops for good with
  `setpriv` to the program's user and group, with only that user's groups. What is cleared: the
  permitted, effective, inheritable and ambient capability sets; no-new-privileges is set, so no
  file or setuid program can raise them again; the environment is the program's own, with no
  variable of the caller's, `TERM` included. The bounding set is the runtime's. It runs the program
  under `timeout -k 10s`, with the image's hard limit, and tells it where its mailbox is.
- **The JobBox's `PATH`** ends with `/home/node/go/bin`, the one directory on it the program may
  write, so nothing it puts there runs in place of a tool. (The Rust job image had the system's
  directories after it.)
- **Where the program writes.** Only under its home, its work directory if it has one, `/tmp`, and
  the runtime's `/dev/shm` and `/dev/mqueue`. The system's other shared directories (`/var/tmp`,
  `/run/lock`) are root's.
- **No credential.** No token or key in any layer, a deleted file included, nor in the image's config
  (its environment, labels and the history of every step), nor in the program's environment.

## Commands

From `packages/images`:

- `pnpm test`: the structural checks, from the files alone (no Docker). CI runs them with the other
  unit tests. They guard against drift by someone working in good faith: a version bumped without
  its digest, a package added without its pin, a download piped into a shell, an entrypoint changed
  out of step with its constants. They are no defence against someone editing a Dockerfile to get
  past them.
- `pnpm test:images`: builds each image for `linux/amd64` and runs it against a fake mailbox, on a
  Docker network with no way out, with a test CA where the platform puts its own. Needs Docker with
  buildx. Builds go through a builder of their own, `mergeloop-images`, held to two CPUs and 4 GiB;
  each container runs with `--cpus=2` and a memory limit. `IMAGES_COLD=1` builds without the cache.
- `pnpm images:clean`: removes the images the tests tagged `mergeloop-images/…`, and their builder.

## Measured

On an Apple-silicon Mac, Docker Desktop, `linux/amd64` emulated, base images already pulled:

| Image     | Cold build | Size (unpacked) | Size (compressed) |
| --------- | ---------- | --------------- | ----------------- |
| JobBox    | 92 s       | 2.52 GB         | 932 MB            |
| Publisher | 31 s       | 316 MB          | 113 MB            |

The JobBox's largest layers: Rust 628 MB, Codex 449 MB, Claude Code 403 MB, the Debian toolchain
396 MB. The CLIs go in a layer each.
