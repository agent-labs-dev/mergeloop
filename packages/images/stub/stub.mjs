#!/usr/bin/env node
// A stand-in for the job program (`mergeloop-job`) and the Publisher (`mergeloop-publisher`), until
// the real ones are bundled into the images. It does what they will do with the mailbox, and
// reports what it was handed:
// - it takes the mailbox's address as `--remote`, and its spec from `GET <remote>/spec`;
// - the Publisher says `POST <remote>/fetched` once it has its spec;
// - it reports in `POST <remote>/files/result.json`, then `POST <remote>/done`;
// - on SIGTERM it exits at once, writing nothing more.
// Its report: who it runs as, its capabilities, its environment, the processes above it, which of
// the spec's paths it may write, and the output of the spec's commands. It reads nothing but the
// spec and the system's own files, and needs no network but the mailbox's.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

process.on("SIGTERM", () => process.exit(143));

const role = basename(process.argv[1] ?? "") === "mergeloop-publisher" ? "publisher" : "job";
const args = process.argv.slice(2);
const at = args.indexOf("--remote");
const remote = at >= 0 ? args[at + 1] : undefined;
if (remote === undefined) {
  process.stderr.write("usage: --remote <mailbox>\n");
  process.exit(2);
}

const post = async (path, body) => {
  const res = await fetch(`${remote}/${path}`, { method: "POST", body });
  if (!res.ok) throw new Error(`POST ${path}: ${res.status}`);
};

const spec = await (await fetch(`${remote}/spec`)).json();
if (role === "publisher") await post("fetched", "");
// The test's way to stop it mid-run: it waits here, a timer keeping it alive, for its signal.
if (spec.hold === true) await new Promise(() => setInterval(() => {}, 60_000));

/** The process's own status fields that say what it may do. */
const status = Object.fromEntries(
  readFileSync("/proc/self/status", "utf8")
    .split("\n")
    .map((line) => line.split(":\t"))
    .filter(([k]) => /^(Cap(Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs|Uid|Gid|Groups)$/.test(k ?? "")),
);

/** Each process from this one's parent up to PID 1: its command line. */
const above = [];
for (let pid = process.ppid; pid > 0; ) {
  const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  above.push({ pid, cmdline });
  if (pid === 1) break;
  pid = Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[1]);
}

/** Whether a file can be made in `dir`; nothing is left behind. */
const writable = (dir) => {
  const file = join(dir, `.probe-${process.pid}`);
  try {
    writeFileSync(file, "");
    rmSync(file);
    return true;
  } catch {
    return false;
  }
};

const run = (argv) => {
  try {
    const out = execFileSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: 60_000 });
    return { argv, status: 0, out: out.trim() };
  } catch (e) {
    return {
      argv,
      status: e.status ?? null,
      out: String(e.stdout ?? "").trim(),
      err: String(e.stderr ?? "").trim(),
    };
  }
};

const bundle = readFileSync("/etc/ssl/certs/ca-certificates.crt", "utf8");
const report = {
  role,
  args,
  uid: process.getuid(),
  gid: process.getgid(),
  groups: process.getgroups(),
  status,
  env: process.env,
  above,
  writable: Object.fromEntries((spec.probe ?? []).map((dir) => [dir, writable(dir)])),
  caInstalled: typeof spec.ca === "string" && bundle.includes(spec.ca.trim()),
  ran: (spec.run ?? []).map(run),
};
await post("files/result.json", JSON.stringify(report));
await post("done", "");
