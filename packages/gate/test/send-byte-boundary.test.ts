import { describe, expect, it } from "@effect/vitest";
import * as Send from "../src/send.ts";

describe("response byte lease boundaries", () => {
  it("delivers the bytes already granted before cutting an oversized upstream chunk", async () => {
    const leases: Array<number> = [];
    const send = Send.sender({
      lease: 10,
      grant: async () => ({ _tag: "Pass" }),
      budgets: {
        denied: async () => true,
        responseBytes: async (n) => {
          leases.push(n);
          return leases.length === 1;
        },
      },
      fetch: async () => new Response(new Uint8Array(15).fill(120)),
    });
    const response = await send(
      {
        role: "job",
        key: "job",
        nonce: "attempt",
        host: "registry.npmjs.org",
        repo: "owner/repo",
        agent: true,
      },
      new Request("https://registry.npmjs.org/package"),
    );
    if (response.body === null) throw new Error("the upstream has a body");
    const reader = response.body.getReader();
    const delivered: Array<number> = [];
    let cut = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        delivered.push(...next.value);
      }
    } catch {
      cut = true;
    }
    expect(cut).toBe(true);
    expect(delivered).toEqual(Array.from({ length: 10 }, () => 120));
  });
});
