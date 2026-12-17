// A run's tokens: minted once, scoped, kept before use, and never handed over once their window
// closed, whatever GitHub's revoke does. Tokens here are made-up strings.
import { describe, expect, it } from "@effect/vitest";
import type { Credential } from "../src/rows.ts";
import * as Tokens from "../src/tokens.ts";

const HOUR = 3_600_000;

const fakes = () => {
  const rows = new Map<Credential, Tokens.Held>();
  const minted: Array<{ readonly contents: Credential }> = [];
  const revoked: Array<string> = [];
  let now = 1_000;
  let n = 0;
  /** What the next revoke does: succeed, fail, or never answer. */
  let revoke: "ok" | "fail" | "hang" = "ok";
  let mintGate: Promise<void> = Promise.resolve();
  const waits: Array<number> = [];
  const store: Tokens.Store = {
    get: async (c) => rows.get(c),
    put: async (h) => void rows.set(h.credential, h),
    delete: async (c) => void rows.delete(c),
    all: async () => [...rows.values()],
  };
  const github: Tokens.GitHub = {
    mint: async (permissions) => {
      minted.push(permissions);
      await mintGate;
      return { token: `fake-token-${++n}`, expiresAt: now + HOUR };
    },
    revoke: (token) => {
      revoked.push(token);
      if (revoke === "hang") return new Promise<void>(() => {});
      return revoke === "ok" ? Promise.resolve() : Promise.reject(new Error("503"));
    },
  };
  const clock: Tokens.Clock = {
    now: () => now,
    after: async (ms) => {
      waits.push(ms);
    },
  };
  return {
    rows,
    minted,
    revoked,
    waits,
    store,
    github,
    clock,
    tokens: () => new Tokens.Tokens(store, github, clock),
    set: (o: { revoke?: "ok" | "fail" | "hang"; now?: number; mintGate?: Promise<void> }) => {
      if (o.revoke !== undefined) revoke = o.revoke;
      if (o.now !== undefined) now = o.now;
      if (o.mintGate !== undefined) mintGate = o.mintGate;
    },
  };
};

describe("a run's token", () => {
  it("is minted once, for contents alone, read or write as its row needs", async () => {
    const f = fakes();
    const t = f.tokens();
    const [a, b] = await Promise.all([t.tokenFor("read"), t.tokenFor("read")]);
    expect(a).toBe(b);
    expect(await t.tokenFor("read")).toBe(a);
    await t.tokenFor("write");
    expect(f.minted).toEqual([{ contents: "read" }, { contents: "write" }]);
  });

  it("is kept before it is handed over", async () => {
    const f = fakes();
    const token = await f.tokens().tokenFor("read");
    expect(f.rows.get("read")).toMatchObject({ token, owed: false });
  });

  it("is minted again once the one kept has expired", async () => {
    const f = fakes();
    const t = f.tokens();
    const first = await t.tokenFor("read");
    f.set({ now: 1_000 + HOUR });
    expect(await t.tokenFor("read")).not.toBe(first);
  });
});

describe("a window's close", () => {
  it("revokes its token, deletes it, and hands it over no more", async () => {
    const f = fakes();
    const t = f.tokens();
    const token = await t.tokenFor("read");
    expect(await t.close("read")).toBe("revoked");
    expect(f.revoked).toEqual([token]);
    expect(f.rows.size).toBe(0);
    await expect(t.tokenFor("read")).rejects.toBeInstanceOf(Tokens.Closed);
    expect(f.minted.length).toBe(1);
  });

  it("with no token minted, mints none after", async () => {
    const f = fakes();
    const t = f.tokens();
    expect(await t.close("write")).toBe("none");
    await expect(t.tokenFor("write")).rejects.toBeInstanceOf(Tokens.Closed);
    expect(f.minted).toEqual([]);
  });

  it("when GitHub's revoke fails, keeps the token owed, never handed over, and the sweep revokes it; the Rust failed the job", async () => {
    const f = fakes();
    const t = f.tokens();
    const token = await t.tokenFor("read");
    f.set({ revoke: "fail" });
    expect(await t.close("read")).toBe("owed");
    expect(f.rows.get("read")).toMatchObject({ token, owed: true });
    await expect(t.tokenFor("read")).rejects.toBeInstanceOf(Tokens.Closed);
    expect(await t.sweep()).toEqual(["owed"]);
    f.set({ revoke: "ok" });
    expect(await t.sweep()).toEqual(["revoked"]);
    expect(f.rows.size).toBe(0);
    expect(f.revoked).toEqual([token, token, token]);
  });

  it(`when GitHub's revoke does not answer within ${Tokens.REVOKE_MS / 1000} s, keeps it owed`, async () => {
    const f = fakes();
    const t = f.tokens();
    await t.tokenFor("write");
    f.set({ revoke: "hang" });
    expect(await t.close("write")).toBe("owed");
    expect(f.waits).toEqual([Tokens.REVOKE_MS]);
    expect(f.rows.get("write")?.owed).toBe(true);
  });

  it("past the token's expiry, deletes it owed with no call: GitHub takes it no more", async () => {
    const f = fakes();
    const t = f.tokens();
    await t.tokenFor("read");
    f.set({ revoke: "fail" });
    await t.close("read");
    f.set({ now: 1_000 + HOUR });
    expect(await t.sweep()).toEqual(["expired"]);
    expect(f.revoked.length).toBe(1);
    expect(f.rows.size).toBe(0);
  });

  it("while its token is minted: the token is revoked as it lands, and never handed over", async () => {
    const f = fakes();
    let land = () => {};
    f.set({ mintGate: new Promise<void>((done) => (land = done)) });
    const t = f.tokens();
    const asked = t.tokenFor("read");
    expect(await t.close("read")).toBe("none");
    land();
    await expect(asked).rejects.toBeInstanceOf(Tokens.Closed);
    expect(f.revoked).toEqual(["fake-token-1"]);
    expect(f.rows.size).toBe(0);
  });

  it("holds across the runner's eviction: a token kept owed is refused and swept by the next", async () => {
    const f = fakes();
    await f.tokens().tokenFor("read");
    f.set({ revoke: "fail" });
    await f.tokens().close("read");
    const after = f.tokens();
    await expect(after.tokenFor("read")).rejects.toBeInstanceOf(Tokens.Closed);
    f.set({ revoke: "ok" });
    expect(await after.sweep()).toEqual(["revoked"]);
  });
});
