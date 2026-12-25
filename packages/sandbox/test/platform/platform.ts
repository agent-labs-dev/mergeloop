// The local platform (test only): what Cloudflare's Containers do for the runner, imitated on local
// Docker, on the points the runner relies on (`README.md` says which, and which it cannot):
// - a container per attempt and run, started from its image with the platform's CA mounted, on an
//   internal network of its own that it shares with the relay alone;
// - the relay answering a box only for the hosts its role has, and the router handing each request
//   on with the props bound to the box it came from, and nothing the box sends;
// - a stopped or destroyed container removed, its disk and its network with it.
// The runner's object reaches it over HTTP (`control`), as its containers port; the relay reaches
// the router. Every container and network is named and labelled `mergeloop-platform-…`, unique to
// one start, and removed by `close`, by a start that fails half-way, and on SIGINT or SIGTERM.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
const JOB = "job.mergeloop.internal";
const MODELS = "models.mergeloop.internal";
const ARTIFACTS = "artifacts.mergeloop.internal";
/** The hosts the platform intercepts for a box: each reaches the relay, and nothing else does. */
export const HOSTS = [JOB, MODELS, ARTIFACTS];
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

/** Why Docker cannot be used here, or none when it can: a test file skips with this reason. */
export const dockerAbsent = (): string | undefined => {
  const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
  if (r.error !== undefined) return `no docker command: ${r.error.message}`;
  return r.status === 0
    ? undefined
    : `docker is not running: ${(r.stderr ?? "").trim().split("\n")[0]}`;
};

/**
 * The hosts the platform intercepts for a box of these props: the job's mailbox for every box; the
 * model proxy for an agent's JobBox; the bundle's parts for a Publisher.
 */
export const hostsFor = (props: unknown): ReadonlyArray<string> => {
  const p = (props ?? {}) as { readonly role?: string; readonly agent?: boolean };
  if (p.role === "publisher") return [JOB, ARTIFACTS];
  return p.agent === true ? [JOB, MODELS] : [JOB];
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

/** An IPv4 address as a number, or none. */
const v4 = (ip: string): number | undefined => {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return undefined;
  return (
    (((parts[0] ?? 0) << 24) |
      ((parts[1] ?? 0) << 16) |
      ((parts[2] ?? 0) << 8) |
      (parts[3] ?? 0)) >>>
    0
  );
};
/** Whether `ip` is in `cidr` (IPv4). */
const within = (ip: string, cidr: string) => {
  const [base, bits] = cidr.split("/");
  const a = v4(ip);
  const b = v4(base ?? "");
  const n = Number(bits);
  if (a === undefined || b === undefined || !Number.isInteger(n)) return false;
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  return (a & mask) === (b & mask);
};

/**
 * Where the router listens: this machine's loopback, which Docker Desktop's boxes reach as
 * `host.docker.internal`; on Linux's Docker Engine, the default bridge's gateway, which the relay
 * is told is `host.docker.internal`.
 */
const routerAddress = () =>
  process.platform === "linux"
    ? must(["docker", "network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"])
    : "127.0.0.1";

/** The local platform: its relay up, its control and router listening. */
export const start = async (o: Options) => {
  // Unique to this start: two starts in one process, or two processes, never share a name.
  const run = `${PREFIX}-${process.pid}-${randomBytes(3).toString("hex")}`;
  const outside = `${run}-out`;
  const relay = `${run}-relay`;
  const label = `${PREFIX}=${run}`;
  /** Each box, by its name: the props bound to it, its own network, that network's addresses. */
  const boxes = new Map<
    string,
    { props: unknown; network: string; subnet: string; hosts: ReadonlyArray<string> }
  >();
  const asked: Array<Asked> = [];
  /** Each request the router handed on, and what the gate answered: the test's record of it. */
  const routed: Array<string> = [];
  /** Each removed box's logs, kept for the test to read. */
  const removedLogs = new Map<string, Ran>();
  /** Requests the router holds, by path, until the test lets them go. */
  const holding = new Map<string, Array<() => void>>();
  const held = new Set<string>();
  const servers: Array<{ close: () => Promise<void> }> = [];

  /** Everything of this start's on Docker, removed: what `close`, a failed start and a signal do. */
  const removeAll = () => {
    for (const id of sh(["docker", "ps", "-aq", "--filter", `label=${label}`]).stdout.split("\n"))
      if (id !== "") sh(["docker", "rm", "-f", id]);
    for (const id of sh([
      "docker",
      "network",
      "ls",
      "-q",
      "--filter",
      `label=${label}`,
    ]).stdout.split("\n"))
      if (id !== "") sh(["docker", "network", "rm", id]);
    boxes.clear();
  };
  const onSignal = (signal: NodeJS.Signals) => {
    removeAll();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.kill(process.pid, signal);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const nameOf = (key: string, attempt: number, run_: number) =>
    `${run}-box-${createHash("sha256").update(key).digest("hex").slice(0, 16)}-${attempt}-${run_}`;
  const running = (name: string) =>
    sh(["docker", "inspect", "-f", "{{.State.Running}}", name]).stdout.trim() === "true";
  /** A box gone, its network with it; its logs kept. */
  const remove = (name: string) => {
    if (sh(["docker", "inspect", name]).status === 0)
      removedLogs.set(name, sh(["docker", "logs", name]));
    sh(["docker", "rm", "-f", name]);
    const box = boxes.get(name);
    if (box !== undefined) {
      sh(["docker", "network", "disconnect", "-f", box.network, relay]);
      sh(["docker", "network", "rm", box.network]);
    }
    boxes.delete(name);
  };

  try {
    must(["docker", "network", "create", "--label", label, outside]);

    // The router: the relay's requests, handed on to the gate with the props of the box whose
    // network they came over. A request from no box's network, or for a host its role has not, is
    // not one the platform would deliver: 404. A `Host` with a port is handed on as it came, for
    // the gate to refuse.
    const router = await listen((req, res) => {
      void (async () => {
        const from = String(req.headers["x-mergeloop-from"] ?? "");
        const hostHeader = String(req.headers["x-mergeloop-host"] ?? "");
        const hostname = hostHeader.replace(/:[0-9]*$/, "");
        const box = [...boxes.values()].find((b) => within(from, b.subnet));
        if (box === undefined || !box.hosts.includes(hostname)) {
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
          if (typeof v === "string" && !k.startsWith("x-mergeloop-") && k !== "host")
            headers[k] = v;
        const out = forward(
          {
            host: gate.hostname,
            port: Number(gate.port),
            method: req.method,
            path: "/gate",
            headers: {
              ...headers,
              "x-mergeloop-props": JSON.stringify({ ...(box.props as object), host: hostname }),
              "x-mergeloop-url": `http://${hostHeader}${path}`,
            },
          },
          (answer) => {
            routed.push(`${req.method} ${hostHeader}${path} ${answer.statusCode}`);
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(res);
          },
        );
        out.on("error", () => {
          routed.push(`${req.method} ${hostHeader}${path} error`);
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(out);
      })();
    }, routerAddress());
    servers.push(router);

    // The relay: on the outside network, which reaches the router; each box's network joins it.
    must([
      "docker",
      "run",
      "-d",
      "--name",
      relay,
      "--label",
      label,
      "--network",
      outside,
      ...(process.platform === "linux" ? ["--add-host", "host.docker.internal:host-gateway"] : []),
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
    // The address the router is reached at from the outside network: what a box would reach, were
    // its network not internal.
    const hostAddress =
      must(["docker", "exec", relay, "getent", "ahostsv4", "host.docker.internal"]).split(
        /\s+/,
      )[0] ?? "";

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
            remove(name);
            // The box's own network, joined by the relay under the hosts its role has, and known
            // to the router before the box is started, so its first request is one the router knows.
            const network = `${name}-net`;
            try {
              must(["docker", "network", "create", "--internal", "--label", label, network]);
              const subnet = must([
                "docker",
                "network",
                "inspect",
                network,
                "-f",
                "{{(index .IPAM.Config 0).Subnet}}",
              ]);
              const hosts = hostsFor(body.props);
              must([
                "docker",
                "network",
                "connect",
                ...hosts.flatMap((h) => ["--alias", h]),
                network,
                relay,
              ]);
              boxes.set(name, { props: body.props, network, subnet, hosts });
              must([
                "docker",
                "run",
                "-d",
                "--name",
                name,
                "--network",
                network,
                "--label",
                label,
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
              return answer({ started: true });
            } catch (e) {
              // Half started: what it made is removed.
              remove(name);
              sh(["docker", "network", "rm", network]);
              return answer({ started: false, why: e instanceof Error ? e.message : String(e) });
            }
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
              "-a",
              "--format",
              "{{.Names}}",
              "--filter",
              `label=${PREFIX}.attempt=${body.key}/${body.attempt}`,
              "--filter",
              `label=${label}`,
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
    servers.push(control);

    return {
      control: `http://127.0.0.1:${control.port}`,
      /** The router's port on the host: what a box must not reach but through the relay. */
      routerPort: router.port,
      /** The router's address as the outside network reaches it: none of a box's way. */
      hostAddress,
      /** Whether the router holds a request to `path` now. */
      holds: (path: string) => (holding.get(path)?.length ?? 0) > 0,
      asked,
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
      /** A box's address on its own network, or none. */
      addressOf: (key: string, attempt: number, run_: number) => {
        const box = boxes.get(nameOf(key, attempt, run_));
        if (box === undefined) return undefined;
        return (
          sh([
            "docker",
            "inspect",
            "-f",
            `{{(index .NetworkSettings.Networks "${box.network}").IPAddress}}`,
            nameOf(key, attempt, run_),
          ]).stdout.trim() || undefined
        );
      },
      /** The props bound to a box of `attempt`/`run`, or none. */
      propsOf: (key: string, attempt: number, run_: number) =>
        boxes.get(nameOf(key, attempt, run_))?.props,
      nameOf,
      logs: (key: string, attempt: number, run_: number) =>
        removedLogs.get(nameOf(key, attempt, run_)) ??
        sh(["docker", "logs", nameOf(key, attempt, run_)]),
      routed,
      close: async () => {
        removeAll();
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        for (const s of servers) await s.close();
      },
    };
  } catch (e) {
    // Half started: what it made is removed, and the signals let go.
    removeAll();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    for (const s of servers) await s.close();
    throw e;
  }
};

export type Platform = Awaited<ReturnType<typeof start>>;
