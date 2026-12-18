// The local platform (test only): what Cloudflare's Containers do for the runner, imitated on local
// Docker, on the points the runner relies on (`README.md` says which, and which it cannot):
// - a container per attempt and run, started from its image with the platform's CA mounted, on a
//   network of the job's own with no way out but the relay;
// - the props bound to that container's intercepts, kept here by its address on that network: the
//   router hands each of its requests on with them, and nothing the container sends;
// - a stopped or destroyed container is removed, its disk with it.
// The runner's object reaches it over HTTP (`control`), as its containers port; the relay reaches
// the router. Every container and network is named `mergeloop-platform-…` and removed by `close`.
import { spawnSync } from "node:child_process";
import {
  createServer,
  request as forward,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Where the platform puts its CA in a running container. */
export const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** The hosts the platform intercepts for a box: each reaches the relay, and nothing else does. */
export const HOSTS = [
  "job.mergeloop.internal",
  "models.mergeloop.internal",
  "artifacts.mergeloop.internal",
];
const HERE = fileURLToPath(new URL(".", import.meta.url));
export const PREFIX = "mergeloop-platform";

export interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** `argv` under `nice -n 15`, waited for. */
export const sh = (argv: ReadonlyArray<string>): Ran => {
  const r = spawnSync("nice", ["-n", "15", ...argv], { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const must = (argv: ReadonlyArray<string>) => {
  const r = sh(argv);
  if (r.status !== 0) throw new Error(`${argv.join(" ")}: ${r.status}\n${r.stderr}`);
  return r.stdout.trim();
};

/** What the platform was asked, in order: the test's record of it. */
export type Asked = { readonly what: string; readonly name: string };

export interface Options {
  /** The image each box starts from, by its container kind. */
  readonly images: Readonly<Record<"jobbox" | "publisher", string>>;
  /** The CA file mounted in each box, as the platform mounts its own. */
  readonly ca: string;
  /** The image the relay runs in: one with Node. */
  readonly relayImage: string;
  /** Where the Worker's gate is, for the router to hand requests on to. */
  readonly gate: () => string;
}

const read = (req: IncomingMessage) =>
  new Promise<string>((done) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
    });
    req.on("end", () => done(b));
  });

const listen = (handler: (req: IncomingMessage, res: ServerResponse) => void, host: string) =>
  new Promise<{ port: number; close: () => Promise<void> }>((done) => {
    const server = createServer(handler);
    server.listen(0, host, () =>
      done({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((c) => server.close(() => c())),
      }),
    );
  });

/** The local platform: its network and relay up, its control and router listening. */
export const start = async (o: Options) => {
  const run = `${PREFIX}-${process.pid}`;
  const network = `${run}-boxes`;
  const outside = `${run}-out`;
  const relay = `${run}-relay`;
  /** Each running box: its name, and the props bound to it, by its address on the network. */
  const boxes = new Map<string, { name: string; props: unknown }>();
  const asked: Array<Asked> = [];
  /** Each request the router handed on, and what the gate answered: the test's record of it. */
  const routed: Array<string> = [];
  /** Each removed box's logs, kept for the test to read. */
  const removedLogs = new Map<string, Ran>();
  /** Requests the router holds, by path, until the test lets them go. */
  const holding = new Map<string, Array<() => void>>();
  const held = new Set<string>();

  must(["docker", "network", "create", "--internal", network]);
  must(["docker", "network", "create", outside]);

  // The router: the relay's requests, handed on to the gate with the props of the box they came
  // from. A request from an address no box has is not one of the platform's: 404.
  const router = await listen((req, res) => {
    void (async () => {
      const from = String(req.headers["x-mergeloop-from"] ?? "");
      const host = String(req.headers["x-mergeloop-host"] ?? "").replace(/:80$/, "");
      const box = boxes.get(from);
      if (box === undefined || !HOSTS.includes(host)) {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      const path = req.url ?? "/";
      if (held.has(path))
        await new Promise<void>((go) => holding.set(path, [...(holding.get(path) ?? []), go]));
      const gate = new URL(o.gate());
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string" && !k.startsWith("x-mergeloop-") && k !== "host") headers[k] = v;
      const out = forward(
        {
          host: gate.hostname,
          port: Number(gate.port),
          method: req.method,
          path: "/gate",
          headers: {
            ...headers,
            "x-mergeloop-props": JSON.stringify({ ...(box.props as object), host }),
            "x-mergeloop-url": `http://${host}${path}`,
          },
        },
        (answer) => {
          routed.push(`${req.method} ${host}${path} ${answer.statusCode}`);
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      out.on("error", () => {
        routed.push(`${req.method} ${host}${path} error`);
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(out);
    })();
  }, "127.0.0.1");

  // The relay, on both networks: the hosts the platform intercepts are its aliases on the boxes'.
  must([
    "docker",
    "run",
    "-d",
    "--name",
    relay,
    "--network",
    network,
    ...HOSTS.flatMap((h) => ["--network-alias", h]),
    "--cpus=1",
    "--memory=256m",
    "-e",
    `ROUTER=host.docker.internal:${router.port}`,
    "-v",
    `${join(HERE, "relay.mjs")}:/relay.mjs:ro`,
    "--entrypoint",
    "node",
    o.relayImage,
    "/relay.mjs",
  ]);
  must(["docker", "network", "connect", outside, relay]);

  const nameOf = (key: string, attempt: number, run_: number) =>
    `${run}-box-${key.slice(0, 12)}-${attempt}-${run_}`;
  const running = (name: string) =>
    sh(["docker", "inspect", "-f", "{{.State.Running}}", name]).stdout.trim() === "true";
  const remove = (name: string) => {
    removedLogs.set(name, sh(["docker", "logs", name]));
    sh(["docker", "rm", "-f", name]);
    for (const [ip, b] of boxes) if (b.name === name) boxes.delete(ip);
  };

  // The control: the runner object's containers port.
  const control = await listen((req, res) => {
    void (async () => {
      const body = JSON.parse((await read(req)) || "{}") as {
        key: string;
        attempt: number;
        run: number;
        container?: "jobbox" | "publisher";
        props?: unknown;
      };
      const name = nameOf(body.key, body.attempt, body.run);
      const answer = (out: unknown) => res.writeHead(200).end(JSON.stringify(out));
      asked.push({ what: req.url ?? "", name });
      switch (req.url) {
        case "/start": {
          if (running(name)) return answer({ started: true });
          sh(["docker", "rm", "-f", name]);
          const r = sh([
            "docker",
            "run",
            "-d",
            "--name",
            name,
            "--network",
            network,
            "--label",
            `${PREFIX}=${run}`,
            "--label",
            `${PREFIX}.attempt=${body.key}/${body.attempt}`,
            "--platform",
            "linux/amd64",
            "--cpus=2",
            "--memory=2g",
            "-v",
            `${o.ca}:${CA_PATH}:ro`,
            o.images[body.container ?? "jobbox"],
          ]);
          if (r.status !== 0) return answer({ started: false, why: r.stderr });
          const ip = must([
            "docker",
            "inspect",
            "-f",
            `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
            name,
          ]);
          boxes.set(ip, { name, props: body.props });
          return answer({ started: true });
        }
        case "/status":
          return answer({ running: running(name) });
        case "/stop":
        case "/destroy":
          remove(name);
          return answer({});
        case "/destroyAttempt": {
          const names = sh([
            "docker",
            "ps",
            "-aq",
            "--filter",
            `label=${PREFIX}.attempt=${body.key}/${body.attempt}`,
            "--filter",
            `label=${PREFIX}=${run}`,
          ])
            .stdout.split("\n")
            .filter(Boolean);
          for (const n of names) remove(n);
          return answer({});
        }
        default:
          return res.writeHead(404).end();
      }
    })();
  }, "127.0.0.1");

  return {
    control: `http://127.0.0.1:${control.port}`,
    /** The router's port on the host: what a box must not reach but through the relay. */
    routerPort: router.port,
    /** Whether the router holds a request to `path` now. */
    holds: (path: string) => (holding.get(path)?.length ?? 0) > 0,
    asked,
    network,
    /** The router holds every request to `path` until `release(path)`. */
    hold: (path: string) => held.add(path),
    release: (path: string) => {
      held.delete(path);
      for (const go of holding.get(path) ?? []) go();
      holding.delete(path);
    },
    /** Whether a box of `attempt`/`run` exists, running or not. */
    exists: (key: string, attempt: number, run_: number) =>
      sh(["docker", "inspect", nameOf(key, attempt, run_)]).status === 0,
    logs: (key: string, attempt: number, run_: number) =>
      removedLogs.get(nameOf(key, attempt, run_)) ??
      sh(["docker", "logs", nameOf(key, attempt, run_)]),
    routed,
    close: async () => {
      for (const id of sh(["docker", "ps", "-aq", "--filter", `label=${PREFIX}=${run}`])
        .stdout.split("\n")
        .filter(Boolean))
        sh(["docker", "rm", "-f", id]);
      sh(["docker", "rm", "-f", relay]);
      sh(["docker", "network", "rm", network]);
      sh(["docker", "network", "rm", outside]);
      await router.close();
      await control.close();
    },
  };
};

export type Platform = Awaited<ReturnType<typeof start>>;
