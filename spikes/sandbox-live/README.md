# S0-live spike (throwaway)

Proves Cloudflare platform facts that the job-sandbox design rests on. Not product code. Results
are in `RESULTS.md`.

- `alchemy.run.ts`: the stack (local state). One Effect-native Worker, `Sbx`, with:
  - two DO classes (`BoxA`, `BoxB`), each with its own DO-managed container (`ImageA`, `ImageB`);
  - an R2 bucket (`Out`).
- `src/worker.ts`: the Worker. Its default handler is either:
  - the **gate**, for requests that carry props minted by a DO through
    `ctx.exports.default({ props })` and handed to the container's intercepts; or
  - an operator control path, guarded by a deploy-time random token (`x-spike-token`), else 404.
- `image-a/`: Debian trixie with curl, setpriv, and a filler layer. Its entrypoint installs the
  intercept CA as root, then drops to uid 1000.
- `image-b/`: Alpine with curl.
- `run/env.sh`: writes a fresh random token to an env file outside the repo.
- `run/lib.sh`: drives the control path. Output is redacted of account ids.

Only `spike-*` stages:

```sh
spikes/sandbox-live/run/env.sh /tmp/job-sandbox/spike/spike.env
pnpm exec alchemy deploy  --config spikes/sandbox-live/alchemy.run.ts --stage spike-sbx --env-file /tmp/job-sandbox/spike/spike.env --no-input --yes
pnpm exec alchemy destroy --config spikes/sandbox-live/alchemy.run.ts --stage spike-sbx --env-file /tmp/job-sandbox/spike/spike.env --no-input --yes
```
