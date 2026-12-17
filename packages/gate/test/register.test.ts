// Registration by role: each container is intercepted for its rows' hosts alone.
import { describe, expect, it } from "@effect/vitest";
import { MAX_REGISTRATIONS, registrations } from "../src/register.ts";
import type { Props } from "../src/rows.ts";

const base = (p: Partial<Omit<Props, "host">> = {}): Omit<Props, "host"> => ({
  role: "job",
  key: "job-key",
  nonce: "nonce-1",
  repo: "owner/repo",
  agent: true,
  ...p,
});
const hosts = (p: Omit<Props, "host">) =>
  registrations(p)
    .map((r) => `${r.scheme}//${r.host}`)
    .sort();

describe("a container is registered for its rows' hosts alone", () => {
  it("a job without an agent: GitHub's fetch and its mailbox", () => {
    expect(hosts(base({ agent: false }))).toEqual([
      "http://job.mergeloop.internal",
      "https://github.com",
    ]);
  });

  it("a job with an agent: its registries and the model proxy besides, within the platform's limit", () => {
    const all = hosts(base());
    expect(all).toContain("http://models.mergeloop.internal");
    expect(all).toContain("https://registry.npmjs.org");
    expect(all).not.toContain("http://artifacts.mergeloop.internal");
    expect(all.length).toBeLessThanOrEqual(MAX_REGISTRATIONS);
  });

  it("a Publisher, by phase", () => {
    const pub = (phase: "preparing" | "publishing" | "push") =>
      hosts(base({ role: "publisher", phase, ...(phase === "push" ? { fork: "a/b" } : {}) }));
    expect(pub("preparing")).toEqual(["http://job.mergeloop.internal", "https://github.com"]);
    expect(pub("publishing")).toEqual([
      "http://artifacts.mergeloop.internal",
      "http://job.mergeloop.internal",
      "https://api.github.com",
      "https://github.com",
    ]);
    expect(pub("push")).toEqual(["http://job.mergeloop.internal", "https://github.com"]);
  });

  it("each with its own host in its props, the rest as given", () => {
    for (const r of registrations(base())) expect(r.props).toEqual({ ...base(), host: r.host });
  });
});
