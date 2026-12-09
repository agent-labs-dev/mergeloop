// No body is read past its route's limit: axum's `DefaultBodyLimit`, 2 MiB, on every route, and
// GitHub's webhook's own 25 MiB (`webhook::MAX_BODY_BYTES`), declared on the route. Past it, a
// 413 with axum's text. Each public route that takes a body, and `/mcp`, which reads its body
// before it knows the caller, at its limit and one byte over.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { app } from "./support.ts";

const MIB = 1024 * 1024;
const OVER = "Failed to buffer the request body: length limit exceeded";

/** A JSON object of exactly `bytes` bytes, its other fields `fields`. */
const json = (bytes: number, fields: Record<string, unknown>): string => {
  const head = JSON.stringify({ ...fields, pad: "" });
  return `${head.slice(0, -2)}${"x".repeat(bytes - head.length)}"}`;
};

/** A form of exactly `bytes` bytes. */
const form = (bytes: number, start: string): string =>
  `${start}&pad=${"x".repeat(bytes - start.length - 5)}`;

const ROUTES: ReadonlyArray<{
  readonly path: string;
  readonly contentType: string;
  readonly body: (bytes: number) => string;
  readonly limit: number;
}> = [
  {
    path: "/api/setup/unlock",
    contentType: "application/json",
    body: (n) => json(n, { token: "t" }),
    limit: 2 * MIB,
  },
  {
    path: "/api/setup/manifest",
    contentType: "application/json",
    body: (n) => json(n, { owner: "o", organization: true }),
    limit: 2 * MIB,
  },
  {
    path: "/oauth/register",
    contentType: "application/json",
    body: (n) => json(n, {}),
    limit: 2 * MIB,
  },
  {
    path: "/oauth/token",
    contentType: "application/x-www-form-urlencoded",
    body: (n) => form(n, "grant_type=x"),
    limit: 2 * MIB,
  },
  {
    path: "/oauth/consent",
    contentType: "application/x-www-form-urlencoded",
    body: (n) => form(n, "request=r&decision=allow"),
    limit: 2 * MIB,
  },
  {
    path: "/mcp",
    contentType: "application/json",
    body: (n) => json(n, { jsonrpc: "2.0", id: 1, method: "ping" }),
    limit: 2 * MIB,
  },
  {
    path: "/webhooks/github",
    contentType: "application/json",
    body: (n) => json(n, {}),
    limit: 25 * MIB,
  },
  {
    path: "/webhooks/stripe",
    contentType: "application/json",
    body: (n) => json(n, {}),
    limit: 2 * MIB,
  },
];

describe("a body past its route's limit is not read", () => {
  for (const r of ROUTES) {
    it.effect(
      `atItsLimitAndOneByteOver: ${r.path}`,
      () => {
        const a = app();
        return a.run(
          Effect.gen(function* () {
            const send = (bytes: number) => {
              const body = r.body(bytes);
              expect(new TextEncoder().encode(body).length).toBe(bytes);
              return a.fetch(
                new Request(`http://localhost:8080${r.path}`, {
                  method: "POST",
                  headers: { "content-type": r.contentType },
                  body,
                }),
              );
            };
            const at = yield* send(r.limit);
            expect(at.status, at.text.slice(0, 80)).not.toBe(413);
            const over = yield* send(r.limit + 1);
            expect([over.status, over.text]).toEqual([413, OVER]);
          }),
        );
      },
      120_000,
    );
  }
});
