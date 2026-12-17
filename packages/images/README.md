# Images

The container images the job sandbox runs, built from this directory:

| Image     | Dockerfile             | What it is                                                                                                                   |
| --------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Publisher | `publisher/Dockerfile` | Debian trixie with git 2.47 and Node 24. Imports a job's bundle, checks it and creates its commits, as `git`, under `/work`. |

Each image runs a stub program for now (`stub/stub.mjs`, installed as the program's name). The stub
does what the real program will do with its mailbox, and reports what it was handed, so the tests
can check the image's contract from inside a running container.

## What each image holds to

- **Pinned inputs.** Every image it starts from or copies from by digest; every Debian package at an
  exact version, from a dated snapshot of the archive, checked against the archive's signed
  `Release` file. A build with a changed upstream fails rather than changes.
- **No network after the downloads.** The downloads are the pinned ones above; every other step runs
  with `--network=none`.
- **The entrypoint.** PID 1 starts as root, installs the platform's CA (it exists only once the
  container runs) and then, in one exec chain, drops for good with `setpriv`: to the program's user
  and group, with only that user's groups, no capabilities, no new privileges, and an environment of
  the program's own. It runs the program under `timeout -k 10s`, with the image's hard limit, and
  tells it where its mailbox is. With no CA it runs nothing.
- **No credential.** No token or key in any layer, a deleted file included, in the image's config, or
  in the program's environment.

## Commands

From `packages/images`:

- `pnpm test`: the structural checks, from the files alone (no Docker). CI runs them with the other
  unit tests.
- `pnpm test:images`: builds each image for `linux/amd64` and runs it against a fake mailbox, on a
  Docker network with no way out, with a test CA where the platform puts its own. Needs Docker with
  buildx. Builds go through a builder of their own, `mergeloop-images`, held to two CPUs and 4 GiB;
  each container runs with `--cpus=2` and a memory limit. `IMAGES_COLD=1` builds without the cache.
- `pnpm images:clean`: removes the images the tests tagged `mergeloop-images/…`, and their builder.

## Measured

On an Apple-silicon Mac, Docker Desktop, `linux/amd64` emulated, base images already pulled:

| Image     | Cold build | Size (unpacked) | Size (compressed) |
| --------- | ---------- | --------------- | ----------------- |
| Publisher | 31 s       | 316 MB          | 113 MB            |
