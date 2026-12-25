// A reply as the response the router sends: each cookie its own `Set-Cookie`, as axum sends them.
import { HttpServerResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import { cookie, redirect, toResponse } from "../src/http.ts";

/** A `Set-Cookie` as a client reads it: `name=value`, then its attributes in any order. */
const read = (header: string) => {
  const [pair, ...attributes] = header.split("; ");
  return { pair, attributes: [...attributes].sort() };
};

describe("toResponse", () => {
  it("sends each cookie in a header of its own, with every attribute the Rust writes", () => {
    const cookies = [
      cookie("mp_oauth", "state.sig", 600_000, true),
      cookie("mp_mcp", "", 0, true),
      cookie("mp_install", "42", 600_000, true),
    ];
    const web = HttpServerResponse.toWeb(toResponse(redirect("/to", cookies)));
    expect(web.status).toBe(303);
    expect(web.headers.get("location")).toBe("/to");
    const sent = web.headers.getSetCookie();
    expect(sent.length).toBe(3);
    expect(sent.map(read)).toEqual(cookies.map(read));
    expect(read(sent[0] ?? "").attributes).toEqual(
      ["HttpOnly", "Max-Age=600", "Path=/", "SameSite=Lax", "Secure"].sort(),
    );
  });

  it("keeps a cookie without Secure without it", () => {
    const web = HttpServerResponse.toWeb(
      toResponse(redirect("/", [cookie("mp_session", "", 0, false)])),
    );
    expect(web.headers.getSetCookie().map(read)).toEqual([
      { pair: "mp_session=", attributes: ["HttpOnly", "Max-Age=0", "Path=/", "SameSite=Lax"] },
    ]);
  });

  it("refuses, as a defect, a cookie it cannot send whole", () => {
    expect(() => toResponse(redirect("/", ["no pair here"]))).toThrow();
  });
});
