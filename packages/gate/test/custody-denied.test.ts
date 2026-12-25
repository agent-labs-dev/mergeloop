// A gate denial stays refused in custody's answer, while still closing the fetch window.
import { describe, expect, it } from "@effect/vitest";
import * as Custody from "../src/custody.ts";
import * as Gate from "../src/decide.ts";
import type { Props } from "../src/rows.ts";

describe("a denied request's custody answer", () => {
  for (const spent of [false, true]) {
    it(`refuses the request and closes the fetch window with spent=${spent}`, () => {
      const props: Props = {
        role: "job",
        key: "job-key",
        nonce: "nonce-1",
        host: "github.com",
        repo: "Owner/Repo",
        agent: true,
      };
      const token = { token: "fake-read", expiresAt: 3_600_000 };
      const decision = Gate.decide(props, {
        method: "GET",
        url: "https://github.com/owner/repo/archive/main.zip",
        headers: [],
      });
      expect(decision._tag).toBe("Deny");
      const out = Custody.step(Custody.start(props, 0, 1_500_000, { read: token }), {
        _tag: "Request",
        decision,
        now: 1,
        spent,
      });
      expect(out.state.creds.read).toEqual({ _tag: "Closed" });
      // Owed for the hour from its close at the least, whatever its expiry.
      expect(out.state.owed).toEqual([
        { ...token, expiresAt: Math.max(token.expiresAt, 1 + Custody.OWED_FOR_MS) },
      ]);
      expect(out.answer).toEqual({ _tag: "Refused" });
    });
  }
});
