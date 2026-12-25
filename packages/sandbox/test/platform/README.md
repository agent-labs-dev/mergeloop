# The local platform (test only)

A stand-in for Cloudflare Containers on local Docker, so the runner's object can start real
containers and the boxes in them can reach the runner the way they would on the platform. It is test
support, not product: nothing in `src` knows about it, and it does not stand in for a live check. A
green run here says the runner, the gate and the mailbox work together, not that the platform does
what this imitates.

Run it on its own command, alone, with nothing else heavy on the machine:

```sh
pnpm --filter @mergeloop/sandbox test:platform
```

It builds the JobBox from `packages/images` (its program bundled first, the image cached while its
files are unchanged) and copies the stub over its program in a layer of its own (`images.ts`), so
the boxes report what they saw from inside. It runs
each box at two CPUs and 2 GiB, and removes every container and network it made when it ends, when
a start fails half-way, and when its run is stopped by SIGINT or SIGTERM. Every name it makes is
unique to one start. `pnpm --filter @mergeloop/images images:clean` removes the image and the
builder afterwards. CI does not run it; a machine with no Docker skips it, saying why. On Linux's
Docker Engine the relay is told where `host.docker.internal` is; that path has not been run here.

## The pieces

| Piece               | Where                         | What it does                                                                                                                                                          |
| ------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The runner's object | `Runner.ts`, in local workerd | `JobRunnerObject.activate`, its containers port calling the platform's control over HTTP; other ports faked and logged                                                |
| The Worker          | `Worker.ts`, in local workerd | `/gate`: the real gate's sender (`Send.sender`), with the runner's `grant` and `budgets`, and the mailbox over HTTP as the upstream for the platform's internal hosts |
| The control         | `platform.ts`, on the host    | starts, checks, stops and removes containers on Docker, each on an internal network of its own, and keeps each box's props by that network                            |
| The relay           | `relay.mjs`, in a container   | the one peer on each box's network: named there as the hosts that box's role has, it hands each request to the router with the address it came from                   |
| The router          | `platform.ts`, on the host    | hands each request to the Worker's gate with the props bound to the box whose network it came over; it refuses only what the platform would never deliver             |

## What it imitates

From the design note's platform facts and the live containers spike:

- **A container per attempt and run,** started from its image with the platform's CA mounted where
  the platform mounts it (`/etc/cloudflare/certs/cloudflare-containers-ca.crt`), so the images'
  entrypoints run as they would.
- **The props are the platform's:** bound when the container starts, kept by the box's own network
  (known to the router before the box starts), and handed on with every request it sends. Nothing
  the container sends names who it is.
- **Only the hosts its role has.** Each box is on an internal network of its own, whose only other
  member is the relay, named there as the hosts the platform intercepts for that box's role: the
  job's mailbox for every box, the model proxy for an agent's JobBox, the bundle's parts for a
  Publisher. A request for any other host is not delivered (404). A `Host` with a port is handed on
  as it came, and the gate refuses it.
- **No way out of a box but the relay, as far as Docker closes it.** The tests show from inside a
  box, each by why it failed: the router behind the relay unresolved by name and unreachable by its
  address (a listener that answers whoever reaches it); a name outside unresolved; another box
  neither resolved nor reachable.
- **Every request goes through the real gate:** `decide`, the sender (one per container run), the
  runner's grant from custody, and its budgets; the mailbox's requests reach the runner's object
  only through the mailbox over HTTP. The tests show the gate refusing a route its rows do not
  allow, a route of the other role's, and an external request whose window has closed, each
  recorded as the runner records a denial.
- **A container that is stopped is gone,** its disk with it: stop and destroy remove it.

## The images it runs (`images.ts`)

- **The JobBox as built,** its program bundled in by the images' `bundle.ts`, and the same with the
  stub copied over that program, for the tests that read the stub's report (`docker`, `s15a`).
- **For a run of the real programs (`s15b`),** test-only layers that copy and remove, with no
  network: the JobBox with a scripted fake `claude` in place of Claude Code and a fixture repository
  inside the box as the spec's clone URL; the Publisher with its own program, bundled the same way,
  in place of its stub. Done's files are then checked by the job program's own check.

## What the stand-in does not close, and what the platform does there

- **The gateway of a box's own network** (the Docker machine's address on it) answers a box that
  reaches for it: any service listening on every address of the Docker machine is reachable there.
  On the platform, a container's only way out is the platform's interception; there is no gateway.
- **IPv6 link-local** addresses on a box's own network reach only the relay there.
- **The run of the real programs (`s15b`) has its spec overridden.** The test's fields go over the
  runner's JobBox spec: the clone URL is a repository inside the box, so the values the runner
  derives for it, the fetch through the gate, the GitHub token and its window are not exercised.
  The platform runs the spec as the runner makes it.
- **The Publisher's preparing run answers `Conflict` without rebasing.** Its program decides from
  the spec alone; the rebase that would find the conflict is not run, and the conflict the JobBox
  resolves is the fixture's. On the platform the Publisher rebases the PR on its base.

## What it cannot imitate

- **HTTPS interception.** The platform terminates a box's HTTPS with its own CA. The relay carries
  plain HTTP only, which is all the mailbox, the proxy and the parts use. External hosts (GitHub,
  registries) are not reachable here at all: the Worker has no upstream for them yet.
  So the run's repository is a bundle inside the box, never fetched through the gate, and the
  Publisher publishes nothing.
- **The platform's scheduling and limits:** cold starts, the instance's real CPU and memory, its
  disk size, the inactivity timeout (ignored here), eviction of the container itself.
- **The platform's own isolation.** Docker on a laptop under emulation is not the platform's VM.
  Isolation is tested live, never here.
- **Re-registering intercepts on the object's boot.** Here the props outlive the object in the host's
  map; on the platform the object registers them again.
- **Timing.** Under emulation everything is slower; no timing in a green run means anything.
