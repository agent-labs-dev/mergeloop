// Throwaway spike (S0-live): platform facts for the job sandbox design. Not product code.
//
// One Effect-native Worker:
// - default fetch = the GATE when the request carries props {job, host} (minted by a DO with
//   ctx.exports.default({ props }) and handed to the container's intercepts);
//   otherwise the operator's CONTROL path, which needs the deploy-time random token.
// - BoxA / BoxB: two Durable Object classes, each with its own Durable Object-managed container.
// - Out: an R2 bucket the gate writes uploads into.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** Bumped to observe which code version serves a request across a redeploy (L3). */
export const VERSION = "v2";

const INTERNAL_HOSTS = ["echo.spike.internal", "slow.spike.internal", "long.spike.internal", "up.spike.internal"];
const HTTPS_HOSTS = ["example.com"];

export class ImageA extends Cloudflare.Container<ImageA>()("ImageA", {
  schedulingPolicy: "durable_object",
  context: `${import.meta.dirname}/../image-a`,
}) {}

export class ImageB extends Cloudflare.Container<ImageB>()("ImageB", {
  schedulingPolicy: "durable_object",
  context: `${import.meta.dirname}/../image-b`,
}) {}

export const Out = Cloudflare.R2.Bucket("Out", { forceDestroy: true });

const decode = (b: ArrayBuffer, max = 16_384) => {
  const s = new TextDecoder().decode(b);
  return s.length > max ? `…${s.slice(-max)}` : s;
};

/** The DO body shared by both classes: start, status, shell, re-register, abort. */
const boxBody = (label: string, image: Effect.Effect<Cloudflare.Container, never, any>) =>
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const box = (yield* image) as Cloudflare.Container;
    return Effect.gen(function* () {
      const register = (job: string) =>
        Effect.gen(function* () {
          const exportsDefault = state.exports.default as (o: { props: Record<string, unknown> }) => Effect.Effect<Cloudflare.Fetcher, unknown>;
          for (const host of INTERNAL_HOSTS) {
            const egress = yield* exportsDefault({ props: { job, host, version: VERSION } });
            yield* box.interceptOutboundHttp(host, egress);
          }
          for (const host of HTTPS_HOSTS) {
            const egress = yield* exportsDefault({ props: { job, host, version: VERSION } });
            yield* box.interceptOutboundHttps(host, egress);
          }
        });
      const sh = (cmd: string, user?: string) =>
        Effect.gen(function* () {
          const t0 = Date.now();
          const p = yield* box.exec(["sh", "-c", cmd], {
            ...(user ? { user } : {}),
            env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: user ? `/home/${user}` : "/root" },
          });
          const out = yield* p.output();
          return { exitCode: out.exitCode, ms: Date.now() - t0, stdout: decode(out.stdout), stderr: decode(out.stderr) };
        }).pipe(Effect.scoped);
      return {
        start: (opts: { order: "before" | "after" | "none"; job: string; diskMb?: number }) =>
          Effect.gen(function* () {
            const t0 = Date.now();
            if (opts.order === "before") yield* register(opts.job);
            yield* box.start({
              instance: { vcpu: 1, memoryMib: 2048, diskMb: opts.diskMb ?? 3000 },
              enableInternet: false,
              labels: { job: opts.job },
            });
            const tStart = Date.now();
            if (opts.order === "after") yield* register(opts.job);
            return { label, version: VERSION, startCallMs: tStart - t0, totalMs: Date.now() - t0 };
          }),
        status: () =>
          Effect.gen(function* () {
            const running = yield* box.running;
            const info = yield* box.inspect().pipe(Effect.orElseSucceed(() => "inspect-error" as const));
            return { label, version: VERSION, at: Date.now(), running, info };
          }),
        sh: (cmd: string, user?: string) => sh(cmd, user),
        reregister: (job: string) => register(job).pipe(Effect.as({ reregistered: true, version: VERSION })),
        abort: () => state.abort("spike: simulate eviction").pipe(Effect.as({ aborted: true })),
        stop: () =>
          Effect.gen(function* () {
            const was = yield* box.running;
            if (was) yield* box.destroy();
            return { wasRunning: was };
          }),
      };
    });
  });

export class BoxA extends Cloudflare.DurableObject<BoxA>()("BoxA", boxBody("A", ImageA)) {}
export class BoxB extends Cloudflare.DurableObject<BoxB>()("BoxB", boxBody("B", ImageB)) {}

/** The gate: what a container's intercepted request reaches, with the props its DO minted. */
const gate = async (req: Request, props: Record<string, unknown>, out: R2Bucket): Promise<Response> => {
  const url = new URL(req.url);
  const tag = { "x-spike-version": VERSION, "x-spike-job": String(props.job) };
  if (props.host !== url.hostname) {
    return new Response(`host mismatch: props=${String(props.host)} url=${url.hostname}\n`, { status: 403, headers: tag });
  }
  if (url.hostname === "echo.spike.internal") {
    return Response.json({ props, method: req.method, url: req.url, version: VERSION }, { headers: tag });
  }
  if (url.hostname === "slow.spike.internal") {
    // L9: silence before the first byte.
    const wait = Number(url.searchParams.get("wait") ?? "200");
    await scheduler.wait(wait * 1000);
    return new Response(`first byte after ${wait}s silence\n`, { headers: tag });
  }
  if (url.hostname === "long.spike.internal") {
    // L3: a long streamed response; each chunk says which code version wrote it.
    const minutes = Number(url.searchParams.get("minutes") ?? "6");
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const w = writable.getWriter();
    const enc = new TextEncoder();
    const t0 = Date.now();
    (async () => {
      let n = 0;
      while (Date.now() - t0 < minutes * 60_000) {
        await w.write(enc.encode(`chunk ${n++} t=${Math.round((Date.now() - t0) / 1000)}s version=${VERSION}\n`));
        await scheduler.wait(5000);
      }
      await w.write(enc.encode(`end version=${VERSION}\n`));
      await w.close();
    })().catch((e) => w.abort(e));
    return new Response(readable, { headers: { ...tag, "content-type": "text/plain" } });
  }
  if (url.hostname === "up.spike.internal") {
    const key = `uploads/${String(props.job)}${url.pathname}`;
    const len = req.headers.get("content-length");
    try {
      if (url.searchParams.get("mode") === "fixed") {
        if (!len) return new Response("411 length required\n", { status: 411, headers: tag });
        const fixed = new FixedLengthStream(Number(len));
        const [toR2, toHash] = req.body!.pipeThrough(fixed).tee();
        const digest = new crypto.DigestStream("SHA-256");
        const [obj] = await Promise.all([out.put(key, toR2), toHash.pipeTo(digest)]);
        const hex = [...new Uint8Array(await digest.digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
        return Response.json({ key, size: obj?.size, sha256: hex, contentLength: len }, { headers: tag });
      }
      // "raw": hand R2 the body as it arrived, through a TransformStream (unknown length).
      const { readable, writable } = new TransformStream();
      req.body!.pipeTo(writable).catch(() => {});
      const obj = await out.put(key, readable);
      return Response.json({ key, size: obj?.size, contentLength: len }, { headers: tag });
    } catch (e) {
      return Response.json({ error: String(e), contentLength: len }, { status: 500, headers: tag });
    }
  }
  if (url.hostname === "example.com") {
    // HTTPS intercept: proves the CA path; passes through.
    const upstream = await fetch(`https://example.com${url.pathname}`, { redirect: "manual" });
    return new Response(upstream.body, { status: upstream.status, headers: { ...tag, "content-type": "text/html" } });
  }
  return new Response("no such host\n", { status: 404, headers: tag });
};

const timingSafeEqual = async (a: string, b: string) => {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
};

export default class Sbx extends Cloudflare.Worker<Sbx>()(
  "Sbx",
  {
    main: import.meta.url,
    compatibility: { date: "2026-11-17" },
    // Generated per run (run/env.sh), never committed.
    env: { SPIKE_TOKEN: Config.Redacted("SPIKE_TOKEN") },
  },
  Effect.gen(function* () {
    const a = yield* BoxA;
    const b = yield* BoxB;
    const out = yield* Cloudflare.R2.ReadWriteBucket(Out);
    const ctx = yield* Cloudflare.WorkerExecutionContext;
    const env = yield* Cloudflare.WorkerEnvironment;
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const native = request.source as Request;
        const props = (yield* ctx.props) as Record<string, unknown>;
        if (props && typeof props.job === "string") {
          const raw = yield* out.raw;
          const res = yield* Effect.promise(() => gate(native, props, raw));
          return HttpServerResponse.fromWeb(res);
        }
        // Control path: `x-spike-token` must match the deploy-time random token, else 404.
        const token = native.headers.get("x-spike-token") ?? "";
        const expected = String((env as Record<string, unknown>).SPIKE_TOKEN ?? "");
        if (!expected || !(yield* Effect.promise(() => timingSafeEqual(token, expected)))) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const url = new URL(native.url);
        const [, box, name, method] = url.pathname.split("/");
        const args = (yield* Effect.promise(() => native.json().catch(() => ({})))) as Record<string, unknown>;
        const ns = box === "b" ? b : a;
        const stub = ns.getByName(name ?? "default") as unknown as Record<string, (...x: unknown[]) => Effect.Effect<unknown, unknown>>;
        const m = (k: string) => stub[k] as (...x: unknown[]) => Effect.Effect<unknown, unknown>;
        const call =
          method === "start" ? m("start")(args)
          : method === "status" ? m("status")()
          : method === "sh" ? m("sh")(args.cmd, args.user)
          : method === "reregister" ? m("reregister")(args.job)
          : method === "abort" ? m("abort")()
          : method === "stop" ? m("stop")()
          : method === "version" ? Effect.succeed({ version: VERSION })
          : Effect.fail(new Error(`unknown method ${method}`));
        const result = yield* call.pipe(Effect.catchCause((c) => Effect.succeed({ error: String(c) })));
        return yield* HttpServerResponse.json(result);
      }),
    };
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
) {}
