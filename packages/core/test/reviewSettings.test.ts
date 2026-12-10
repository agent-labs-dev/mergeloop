import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as S from "../src/reviewSettings.ts";

const overridesFromJson = (json: string): S.ReviewOverrides =>
  Schema.decodeUnknownSync(S.ReviewOverrides)(JSON.parse(json));
const overridesToJson = (o: S.ReviewOverrides): string =>
  JSON.stringify(Schema.encodeSync(S.ReviewOverrides)(o));
const settingsFromJson = (json: string): S.ReviewSettings =>
  Schema.decodeUnknownSync(S.ReviewSettings)(JSON.parse(json));
const settingsToJson = (s: S.ReviewSettings): string =>
  JSON.stringify(Schema.encodeSync(S.ReviewSettings)(s));

describe("reviewSettings", () => {
  it("aRepoOverridesWhatItSetsAndKeepsTheRest", () => {
    const ws: S.ReviewSettings = { ...S.DEFAULT_SETTINGS, enabled: true };
    const repo: S.ReviewOverrides = {
      enabled: Option.none(),
      bars: { security: S.BAR_ALWAYS, other: S.barFrom(65) },
      require_resolved: Option.none(),
      depth: Option.none(),
    };
    const s = S.withOverrides(ws, repo);
    expect(s.enabled).toBe(true);
    expect(S.bar(s, "security")).toEqual(S.BAR_ALWAYS);
    expect(S.bar(s, "other")).toEqual(S.barFrom(65));
    expect(S.bar(s, "dependencies")).toEqual(S.barFrom(70));
    const off = S.withOverrides(ws, { ...S.NO_OVERRIDES, enabled: Option.some(false) });
    expect(off.enabled).toBe(false);
  });

  // The Rust reads and writes the config file's YAML; the JSON here is the same serde data model.
  it("barsReadAsPercentsOrAlwaysAsk", () => {
    const o = overridesFromJson(`{"bars":{"security":"always_ask","other":70}}`);
    expect(o.bars.security).toEqual(S.BAR_ALWAYS);
    expect(o.bars.other).toEqual(S.barFrom(70));
    expect(overridesToJson(o)).toBe(`{"bars":{"security":"always_ask","other":70}}`);
    for (const bad of [
      `{"bars":{"other":40}}`,
      `{"bars":{"other":101}}`,
      `{"bars":{"other":"never"}}`,
      `{"bars":{"styling":80}}`,
    ]) {
      expect(() => overridesFromJson(bad), bad).toThrow();
    }
  });

  it("depthIsStandardUnlessTheWorkspaceOrTheRepoSetsIt", () => {
    expect(S.DEFAULT_SETTINGS.depth).toBe("standard");
    // Settings stored before depth existed read as standard.
    const old = settingsFromJson(`{"enabled":true,"bars":{}}`);
    expect(old.depth).toBe("standard");
    const ws: S.ReviewSettings = { ...S.DEFAULT_SETTINGS, depth: "quick" };
    expect(S.withOverrides(ws, S.NO_OVERRIDES).depth).toBe("quick");
    const o = overridesFromJson(`{"depth":"deep"}`);
    expect(S.isEmpty(o)).toBe(false);
    expect(S.withOverrides(ws, o).depth).toBe("deep");
    expect(overridesToJson(o)).toBe(`{"depth":"deep"}`);
    expect(() => overridesFromJson(`{"depth":"thorough"}`)).toThrow();
    expect(S.DEPTH_ALL.map((d) => [S.depthAsStr(d), S.reviewers(d)])).toEqual([
      ["quick", 1],
      ["standard", 1],
      ["deep", 3],
    ]);
  });

  // Not in the Rust suite: the JSON is a hard contract, so each form is pinned.

  it("settingsRoundTripSerdeJson", () => {
    const json = `{"enabled":true,"bars":{"security":60,"migrations":"always_ask","dependencies":70,"public_api":70,"other":80},"require_resolved":true,"depth":"standard"}`;
    expect(settingsToJson(S.DEFAULT_SETTINGS)).toBe(json);
    expect(settingsFromJson(json)).toEqual(S.DEFAULT_SETTINGS);
    // Keys in any order read, and go out in `Kind` order, as a `BTreeMap` writes them.
    const shuffled = settingsFromJson(
      `{"depth":"deep","bars":{"other":55,"security":"always_ask"},"require_resolved":false,"enabled":false,"extra":1}`,
    );
    expect(settingsToJson(shuffled)).toBe(
      `{"enabled":false,"bars":{"security":"always_ask","other":55},"require_resolved":false,"depth":"deep"}`,
    );
    // An older row without `require_resolved` waits for threads.
    expect(settingsFromJson(`{"enabled":false,"bars":{}}`).require_resolved).toBe(true);
    // `bars` has no default.
    expect(() => settingsFromJson(`{"enabled":true}`)).toThrow();
    // A bar missing from stored settings is the default's.
    expect(S.bar(old(), "migrations")).toEqual(S.BAR_ALWAYS);
  });

  it("overridesLeaveOutWhatTheyDoNotSet", () => {
    expect(overridesToJson(S.NO_OVERRIDES)).toBe(`{}`);
    expect(S.isEmpty(overridesFromJson(`{}`))).toBe(true);
    // `null` is an unset option, as serde reads it.
    expect(
      S.isEmpty(overridesFromJson(`{"enabled":null,"require_resolved":null,"depth":null}`)),
    ).toBe(true);
    const all = overridesFromJson(
      `{"depth":"quick","require_resolved":false,"bars":{"public_api":50},"enabled":true}`,
    );
    expect(overridesToJson(all)).toBe(
      `{"enabled":true,"bars":{"public_api":50},"require_resolved":false,"depth":"quick"}`,
    );
    // `deny_unknown_fields`.
    expect(() => overridesFromJson(`{"enabled":true,"bar":{}}`)).toThrow(/unknown field `bar`/);
  });

  it("barsEncodeAnyPercentAndQuoteBadTextAsRustDebugDoes", () => {
    // `From<Bar> for BarText` cannot fail: only reading checks the range.
    expect(Schema.encodeSync(S.Bar)(S.barFrom(40))).toBe(40);
    expect(Schema.encodeSync(S.Bar)(S.barFrom(200))).toBe(200);
    const decode = Schema.decodeUnknownSync(S.Bar);
    expect(() => decode("\u0000")).toThrow('"\\0" is not a percent or `always_ask`');
    expect(() => decode("\u200b")).toThrow('"\\u{200b}" is not a percent or `always_ask`');
    expect(() => decode('a"\\\t')).toThrow('"a\\"\\\\\\t" is not a percent or `always_ask`');
  });

  it("barsAreU8PercentsFromFiftyToAHundredOrAlwaysAsk", () => {
    const decode = Schema.decodeUnknownSync(S.Bar);
    expect(decode(50)).toEqual(S.barFrom(50));
    expect(decode(100)).toEqual(S.barFrom(100));
    expect(decode("always_ask")).toEqual(S.BAR_ALWAYS);
    expect(() => decode(49)).toThrow(/49 is not a percent from 50 to 100/);
    expect(() => decode(101)).toThrow(/101 is not a percent from 50 to 100/);
    expect(() => decode("Always_Ask")).toThrow(/"Always_Ask" is not a percent or `always_ask`/);
    // Not a `u8`: serde's untagged `BarText` matches neither variant.
    for (const bad of [256, -1, 70.5, null, true]) {
      expect(() => decode(bad), String(bad)).toThrow();
    }
    expect(Schema.encodeSync(S.Bar)(S.barFrom(65))).toBe(65);
    expect(Schema.encodeSync(S.Bar)(S.BAR_ALWAYS)).toBe("always_ask");
    expect(S.sends(S.barFrom(80), 80)).toBe(true);
    expect(S.sends(S.barFrom(80), 79)).toBe(false);
    expect(S.sends(S.BAR_ALWAYS, 100)).toBe(false);
    expect(S.barEquals(S.barFrom(80), S.barFrom(80))).toBe(true);
    expect(S.barEquals(S.barFrom(80), S.BAR_ALWAYS)).toBe(false);
  });

  it("kindsAndDepthsAsTheConfigNamesThem", () => {
    expect(S.KIND_ALL.map(S.kindAsStr)).toEqual([
      "security",
      "migrations",
      "dependencies",
      "public_api",
      "other",
    ]);
    expect(S.KIND_DEFAULT).toBe("other");
    expect(S.votesOn("standard", "security")).toBe(true);
    expect(S.votesOn("quick", "other")).toBe(false);
    expect(S.votesOn("deep", "other")).toBe(true);
  });
});

const old = (): S.ReviewSettings => settingsFromJson(`{"enabled":true,"bars":{}}`);
