// The name on the consent page: shown only if every character is on a short allowlist, else the
// page says the client gave none. A denylist over Unicode does not converge: names that draw
// nothing, marks stacked over the lines around them, runs that overflow the page, a lone
// surrogate. The cookie's client, and a stored consent's, go through the same function.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { askPage, shownClient, shownName } from "../src/consent.ts";
import type { McpClient } from "../src/mcpClient.ts";

const client = (name: string): McpClient => ({
  redirectUri: "http://127.0.0.1:9/cb",
  state: Option.none(),
  challenge: "c",
  name: Option.some(name),
  userCode: Option.none(),
});

const BAD = [
  "",
  "   ",
  "...",
  "⠀",
  "ㅤ",
  "ᅟ",
  "Claude͏",
  "Claude️",
  `a${"́".repeat(50)}`,
  "a".repeat(65),
  "\ud800",
  "Claude‮edoC",
  "Cl​aude",
  "Claude 🤖",
  "Clau<de",
  'Clau"de',
  "Clau\nde",
  "Cláude",
];

const GOOD = [
  "Claude Code",
  "mergeloop login",
  "Nebula",
  "GitHub Copilot (VS Code)",
  "a",
  "x".repeat(64),
  "A.B-C_D, E'F+G:H/I!J?#@&",
];

describe("the name on the consent page", () => {
  it("showsOnlyANameOfTheAllowlist", () => {
    for (const n of BAD) expect(shownName(n), JSON.stringify(n)).toEqual(Option.none());
    for (const n of GOOD) expect(shownName(n), n).toEqual(Option.some(n));
  });

  it("aNameItWillNotShowIsAsNoName", () => {
    for (const n of BAD) {
      const page = askPage(Option.getOrThrow(shownClient(client(n))), "ana", "r");
      expect(page, JSON.stringify(n)).toContain("It gave no name.");
      expect(page).not.toContain("It calls itself");
    }
    expect(askPage(Option.getOrThrow(shownClient(client("Claude Code"))), "ana", "r")).toContain(
      "It calls itself <strong>Claude Code</strong>",
    );
  });

  it.effect("anyStringIsShownOnlyAsAllowlistCharacters", () =>
    Effect.sync(() => {
      // Seeded: random strings over all of Unicode, the BMP's edges and ASCII.
      let a = 7;
      const rand = () => {
        a = (a * 1_103_515_245 + 12_345) % 2 ** 31;
        return a / 2 ** 31;
      };
      for (let i = 0; i < 5000; i++) {
        const len = Math.floor(rand() * 70);
        let s = "";
        for (let j = 0; j < len; j++) {
          const r = rand();
          const cp =
            r < 0.6
              ? 0x20 + Math.floor(rand() * 0x5f)
              : r < 0.9
                ? Math.floor(rand() * 0x10000)
                : Math.floor(rand() * 0x110000);
          s += cp >= 0xd800 && cp <= 0xdfff ? String.fromCharCode(cp) : String.fromCodePoint(cp);
        }
        const shown = shownName(s);
        if (Option.isSome(shown)) {
          expect(shown.value).toMatch(/^[A-Za-z0-9 .,\-_'()+:/!?#@&]{1,64}$/);
          expect(shown.value).toMatch(/[A-Za-z0-9]/);
        }
      }
    }),
  );
});
