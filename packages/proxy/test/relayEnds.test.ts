// The relay's one state machine and one end policy (review 8, J3, J4): every order of up to one
// frame here, up to three in `sweeps/relayEnds.test.ts`; and the named cases.
import { describe, expect, it } from "vitest";
import { type Call, type Ledger, type Outcome, relay } from "../src/relay.ts";
import { body, events, everyEnd, grant, OPENING } from "./relayEnds.ts";
import { until } from "./upstream.ts";

describe("one state machine and one end policy, for every order, chunking and end write (review 8, J3, J4)", () => {
  for (const api of ["messages", "responses"] as const)
    it(`${api}: every order of up to one frame, every chunking of its events, every end-write mode`, async () => {
      const { cases, failures } = await everyEnd(api, 1);
      expect(failures).toEqual([]);
      expect(cases).toBeGreaterThan(20);
    });

  it("output read before the CLI hangs up, while the record is still asked to cut, is the model's answer: buffered counts", async () => {
    for (const api of ["messages", "responses"] as const) {
      let release = () => {};
      const cutting = new Promise<void>((r) => {
        release = r;
      });
      let cutAsked = false;
      const told: Array<Outcome> = [];
      const ledger: Ledger = {
        settle: async () => {},
        cut: () => {
          cutAsked = true;
          return cutting;
        },
        answered: async (o) => {
          told.push(o);
        },
      };
      const call: Call = {
        api,
        grant: grant(api),
        token: "job_cmVsYXktZW5kcy10b2tlbi1mb3ItdGVzdHMtMDAw",
        ledger,
        abort: () => {},
        endedByJob: () => false,
        writes: "none",
      };
      // The output and a line that is no line, in one chunk: the output is held for the cut.
      const chunk = `${OPENING[api]}${events(api, "output", 0).join("")}not a field\n\n`;
      const res = await relay(call, new Response(body([chunk]), { status: 200 }));
      const reader = res.body?.getReader();
      const read = reader?.read().catch(() => undefined);
      await until(() => cutAsked);
      const cancelled = reader?.cancel();
      release();
      await cancelled;
      await read;
      expect([api, told]).toEqual([api, ["model-response"]]);
    }
  });

  it("a provider's error (400, 429, 500) is settled at nothing, never cut, whatever the record does, and answered with its status", async () => {
    let cases = 0;
    for (const status of [400, 429, 500])
      for (const fails of [0, 1, 2, 3, "reply lost"] as const) {
        const log: Array<string> = [];
        const told: Array<Outcome> = [];
        let asked = 0;
        let taken = false;
        const ledger: Ledger = {
          settle: async (amount) => {
            asked++;
            log.push(`settle ${amount}`);
            if (fails === "reply lost") {
              taken = true;
              if (asked === 1) throw new Error("its reply was lost");
              return;
            }
            if (asked <= fails) throw new Error("the record is down");
            taken = true;
          },
          cut: async () => {
            log.push("cut");
          },
          answered: async (o) => {
            told.push(o);
          },
        };
        const call: Call = {
          api: "messages",
          grant: grant("messages"),
          token: "job_cmVsYXktZW5kcy10b2tlbi1mb3ItdGVzdHMtMDAw",
          ledger,
          abort: () => {},
          endedByJob: () => false,
          writes: "none",
        };
        const res = await relay(call, new Response('{"error":{"type":"x"}}', { status }));
        cases++;
        const asks = fails === "reply lost" ? 2 : Math.min(fails + 1, 2);
        expect([status, fails, res.status, log, told, taken]).toEqual([
          status,
          fails,
          status,
          Array.from({ length: asks }, () => "settle 0"),
          [status === 400 ? "other" : "refusal"],
          fails === "reply lost" || fails < 2,
        ]);
      }
    console.log(`relay ends non-2xx: ${cases} cases`);
    expect(cases).toBe(15);
  });
});
