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

It builds the JobBox's stub image from `packages/images` (cached while its files are unchanged), runs
each box at two CPUs and 2 GiB, and removes every container and network it made when it ends.
`pnpm --filter @mergeloop/images images:clean` removes the image and the builder afterwards.

## The pieces

| Piece       | Where                       | What it does                                                                                                                                          |
| ----------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| The control | `platform.ts`, on the host  | starts, checks, stops and removes containers on Docker, and keeps each box's props by its address                                                     |
| The relay   | `relay.mjs`, in a container | the one route out of a box's network: aliased to the hosts the platform intercepts, it hands each request to the router with the address it came from |
| The router  | `platform.ts`, on the host  | hands each request to the Worker's gate with the props bound to the box it came from; it decides nothing                                              |

## What it imitates

From the design note's platform facts and the live containers spike:

- **A container per attempt and run,** started from its image with the platform's CA mounted where
  the platform mounts it (`/etc/cloudflare/certs/cloudflare-containers-ca.crt`), so the images'
  entrypoints run as they would.
- **The props are the platform's:** bound when the container starts, kept by its address, and handed
  on with every request it sends. Nothing the container sends names who it is.
- **No route out but the intercepted hosts.** The box's network is `--internal`. Its only peer is the
  relay, which carries the hosts the platform intercepts (`job`, `models`, `artifacts`
  `.mergeloop.internal`). The test checks from inside a box that the router behind the relay, an
  address outside, and a name outside are each unreachable.
- **A container that is stopped is gone,** its disk with it: stop and destroy remove it.

## What it cannot imitate

- **HTTPS interception.** The platform terminates a box's HTTPS with its own CA. The relay carries
  plain HTTP only, which is all the mailbox, the proxy and the parts use. External hosts (GitHub,
  registries) are not reachable here at all: the Worker has no upstream for them yet.
- **The platform's scheduling and limits:** cold starts, the instance's real CPU and memory, its
  disk size, the inactivity timeout (ignored here), eviction of the container itself.
- **The platform's own isolation.** Docker on a laptop under emulation is not the platform's VM.
  Isolation is tested live, never here.
- **Re-registering intercepts on the object's boot.** Here the props outlive the object in the host's
  map; on the platform the object registers them again.
- **Timing.** Under emulation everything is slower; no timing in a green run means anything.
