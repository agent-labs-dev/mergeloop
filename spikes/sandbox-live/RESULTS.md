# S0-live results (2026-12-10, stage `spike-sbx`)

**Setup.**
- `@alchemy.run/cloudflare` 2.0.0-beta.88, compatibility date `2026-11-17`.
- An Effect-native Worker with two DO classes and their containers, plus an R2 bucket.
- Image A: Debian trixie, curl, setpriv, filler. Image B: Alpine, curl.
- Instance: 1 vCPU, 2 GiB, `diskMb` 3000.
- Times are UTC.
- Account identifiers are redacted everywhere.

| # | Check | What ran | Observed | Changes in the design note |
|---|---|---|---|---|
| L16 | The gate as an Effect-native Worker's **default** handler, reached with props as an intercept target | DO: `yield* state.exports.default({ props: { job, host, version } })` → `interceptOutboundHttp(host, egress)`; container: `curl http://echo.spike.internal/hello` | 200 in 193 ms; the handler read `ctx.props` = `{ job: "cold1", host: "echo.spike.internal", version: "v1" }`. A request to the Worker without props and without the token got an empty 404 | none: §1's wiring stands. The fallback (an async Worker with a named entrypoint) is not needed |
| — | Two DO classes each with their own container, in one Worker | `BoxA`+`ImageA`, `BoxB`+`ImageB`; both started | both ran (`B`: `boot-b`, `x86_64`); deploy created `Sbx/BoxA-Containers` and `Sbx/BoxB-Containers` | none (Publisher + JobBox as two classes holds) |
| — | Intercept order around `start()` | (a) register then `start`; (b) `start` then register | (a) the entrypoint saw the CA (`ca-present`, `ca-installed`); HTTPS via the intercept worked as uid 1000 and as root (200). (b) the entrypoint saw no CA (`ca-absent`); HTTP intercepts worked; HTTPS failed `curl: (60) self-signed certificate in certificate chain` | confirms "register **before** `start()`" (§1, §3.1). Alchemy's "re-register after each start" doc is about re-registration, not first registration |
| — | Host routing of plain-HTTP intercepts | `curl -H "Host: slow.spike.internal" http://echo.spike.internal/x` | the request reached the **`slow`** registration, with `slow`'s props. For HTTP intercepts the `Host` header selects the registration | §4.1: the props-vs-host check stays (it held). Note in §4.1 that for internal HTTP hosts the `Host` header selects the registration, so per-host props are what identify the row |
| — | A host with no intercept | `curl http://neverland.example/` | `Could not resolve host` (rc 6) | none |
| L2 | Cold start: what `running` and `inspect()` say during it | `start` then `status` + `exec` every 2 s | `start` returned in 7 ms. At t+0, `running: true` and `inspect()` returned our labels with `image: ""`; the first `exec` answered at t+0, with the entrypoint mid-way (`ca-present`, not yet dropped). By t+5 s the image was filled in and the entrypoint had dropped to uid 1000. **Caveat:** a 200 MiB image that had just been prepared, so not the spike's 28-44 s worst case | §3.4: "never judged before `bootDeadline`" stays. Readiness is the job program's first mailbox call (or a marker), not `running` or `exec`: `running` is true before the entrypoint finishes |
| L3 | A redeploy and an eviction mid-run | a 6-minute streamed response through an intercept; redeploy to v2 at 20:06:23-20:07:27; then `state.abort()` | (1) After the redeploy the Worker served v2, while the DO instance with a held RPC was still v1. (2) The long stream kept flowing, still written by the v1 isolate. (3) A new request through intercepts **registered under v1** was served by **v2** code, with v1's props intact. (4) `abort()` killed the held `exec` RPC (`RpcCallError … simulate eviction`), but the container and the process inside it kept running; after the abort the DO was v2, `running: true`, intercepts worked, the stream continued. End of stream: see the L5 run | §3.4 / §1: intercepts survive a redeploy and an eviction and route to the new code; re-registering on boot is still done (cheap, and it updates props). A held RPC dies with its DO, which the mailbox shape already assumes (nothing is held) |
| L3 (end) | the long stream's end | — | lost: the container stopped under L5 before the stream's last lines could be read | — |
| — | Detached `exec` | `setsid -f sh -c "curl … > /tmp/long.out"` via `exec` | the `exec` did **not** return: the inner shell kept the `exec`'s stdout pipe, so the RPC was held until the abort killed it | moot for the design (no `exec` driving); a container-side launcher must close its stdio (`</dev/null >/dev/null 2>&1`) |
| L9 | A first byte after > 180 s of silence through an internal intercept | gate waits 200 s, then answers | `code=200 ttfb=200.005556`, body intact | §12 L9 settled: no keepalive needed up to 200 s |
| — | Upload into R2 through the gate | 16 MiB `PUT` with `Content-Length`, gate → `FixedLengthStream` → R2 `put`, teed to SHA-256 | size 16 777 216, hash matched, 1.8 s | §5.2 stands |
| — | Unknown length into R2 | (a) chunked body through a `TransformStream`; (b) a body **with** `Content-Length` but piped through a `TransformStream` | both: `TypeError: Provided readable stream must have a known length (request/response body or readable half of FixedLengthStream)` | §5.2: also note that any `TransformStream` in the path loses the length; only the raw request body or a `FixedLengthStream` will do |
| — | Early refusal without reading the body | chunked upload to the fixed-length route → the gate answers 411 without reading | the client got the 411 but hung until its 60 s timeout | §5.2: a refusal cancels the request body (`request.body.cancel()`) before answering |
| — | `setpriv` and CA install in the entrypoint | entrypoint as root: install the CA, then `exec setpriv --reuid 1000 --regid 1000 --init-groups --reset-env -- sh -c 'export …; exec timeout -k 10s 60m sleep infinity'` | PID 1 runs as `app` (uid 1000), `CapEff` 0. The CA file is `/etc/cloudflare/certs/cloudflare-containers-ca.crt` (648 bytes, root, 0644) | §8 and §7.1 entrypoints stand. Add `--no-new-privs` (it showed `NoNewPrivs: 0` without it) |
| — | `exec({ user })` | `exec(["sh","-c","id"], { user: "app", env: { HOME } })` | `uid=1000(app)`, HOME as passed | none |
| L14 | Image size; push time; whether the image counts against `diskMb` | Image A with a 200 MiB filler, `diskMb` 3000 | root fs `/dev/vdb` 2 929 688 KB total, **68 608 KB used at boot** although the image holds a 200 MiB file. **The image does not count against `diskMb`.** Push: an earlier 537 MB random layer went up in about 90 s (≈ 6 MB/s). Full deploy with prepared images: 128 s | §8: `diskMb` is for the job's own data; 20 000 is generous, keep it. First-deploy estimate unchanged |
| — | Image preparation of a large random layer | Image A with 512 MiB from `/dev/urandom` | Cloudflare's preparation failed after 14 min: `ContainerImagePreparationError: runtime image build failed`. A retry failed in 2 s (the failure is cached per digest). With a 200 MiB zero filler it prepared in 17 s | §8 / S7a: watch preparation of the real job image (~3-4 GB); add to the S18a smoke. Cause unknown (size, entropy, or a transient) [U] |
| L12 | The Go proxy's bucket | `curl -I https://proxy.golang.org/github.com/aws/aws-sdk-go/@v/v1.55.5.zip` (public, from this machine) | `302` → `https://storage.googleapis.com/proxy-golang-org-prod/<hash>-<module>-<version>.zip?Expires=…&GoogleAccessId=…&Signature=…` | §4.2 row 7: prefix `/proxy-golang-org-prod/`, signed query preserved |
| L13 | Registry list and delete | read Cloudflare's image-management page and the SDK Alchemy bundles | Docs give `wrangler containers images delete <IMAGE>:<TAG>` (and `cf containers images delete`) but no list and no REST endpoint. `@distilled.cloud/cloudflare` has registry credentials and preparation calls, but no image list or delete. **Not settled live**: it needs wrangler's own login, which only the owner runs | §8 pruning: [U] stays; the fallback stands |
| L5 | A running container while its DO sleeps, with no `setInactivityTimeout` | `idle1` started at 20:07:34 with no inactivity timeout set, then left without requests; checked at 20:23:05 | **stopped**: `running: false`, `inspect()` null; `exec` refused. `cold1` (last DO request ≈ 20:08) was stopped too, so the long stream's last lines were lost with it. The exact stop delay was not measured (≤ 15 min) | **changes §8**: without an inactivity timeout, a container dies when its DO goes idle, and a job can run many minutes without a mailbox call. The runner calls `setInactivityTimeout(JOB_CEILING)` right after every `start()` and on every boot with a container running, as the 2026-12-08 spike did |
| L26 | Repo-scoped write token pushing to a fork (V14) | not run: needs a GitHub App installation, which this spike does not use | — | stays [U] |

## Left on the account

The stage is destroyed: the Worker, both container applications and the R2 bucket. The login
probe Worker was destroyed earlier. **Cloudflare keeps the registry images** (Alchemy's destroy
removes only its state):

| Repository | Tag | What |
|---|---|---|
| `sandboxlive-imagea-spike-sbx-mf4433x52pz6pvgi` | `312a4a154d8543d8` | image A, 512 MiB random filler (preparation failed) |
| `sandboxlive-imagea-spike-sbx-mf4433x52pz6pvgi` | `89380392b00c7bcb` | image A, 200 MiB zero filler |
| `sandboxlive-imageb-spike-sbx-5dffrkbexggv4fzk` | `05b93e44c12955ca` | image B |

They can be deleted with `wrangler containers images delete <repo>:<tag>` (needs wrangler's login).
No snapshots were taken.
