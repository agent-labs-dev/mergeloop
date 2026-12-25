// A path judged as the router reads it (`prefixes`): the router's own table, so a spelling the
// routes take is one the checks take.
import { describe, expect, it } from "vitest";
import { prefixes } from "../src/RouterPaths.ts";

describe("a path under some prefixes, as the router reads it", () => {
  const under = prefixes(["/api", "/.well-known", "setup/"]);

  it("is the prefix itself and all under it, whatever the case, slashes or escapes", () => {
    for (const path of [
      "/api",
      "/api/",
      "/api/w/1",
      "//api/w/1",
      "/API/W/1",
      "/%61pi/x",
      "/api%2Fx",
      "/api?x=1",
      "/api;v=1/x",
      "/.well-known/x",
      "/setup",
    ])
      expect([path, under(path)]).toEqual([path, true]);
  });

  it("is no other path, nor one beginning like a prefix", () => {
    for (const path of ["/", "/apix", "/acme/api", "/api:bad/x", "/%E0%A4%A", "/x?api"])
      expect([path, under(path)]).toEqual([path, false]);
  });
});
