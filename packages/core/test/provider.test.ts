import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Provider from "../src/provider.ts";

// `lib.rs` has no test of `Provider`: these pin its serde form and its tables.
describe("provider", () => {
  it("serializesLowercase", () => {
    const cases: ReadonlyArray<[Provider.Provider, string]> = [
      ["anthropic", `"anthropic"`],
      ["openai", `"openai"`],
      ["openrouter", `"openrouter"`],
    ];
    for (const [provider, json] of cases) {
      expect(JSON.stringify(Schema.encodeSync(Provider.Provider)(provider))).toBe(json);
      expect(Schema.decodeUnknownSync(Provider.Provider)(JSON.parse(json))).toBe(provider);
      expect(Provider.parse(Provider.asStr(provider))).toEqual(Option.some(provider));
    }
    expect(() => Schema.decodeUnknownSync(Provider.Provider)("open_ai")).toThrow();
    expect(() => Schema.decodeUnknownSync(Provider.Provider)("OpenAI")).toThrow();
    expect(Provider.parse("OpenAI")).toEqual(Option.none());
    expect(Provider.DEFAULT).toBe("anthropic");
    expect(Provider.SUPPORTED).toEqual(["anthropic", "openai"]);
  });

  it("namesAndModels", () => {
    expect(Provider.name("openai")).toBe("OpenAI");
    expect(Provider.name("openrouter")).toBe("OpenRouter");
    expect(Provider.credential("openai")).toBe("OpenAI API key or ChatGPT login");
    expect(Provider.credential("anthropic")).toBe("Anthropic API key");
    expect(Provider.models("anthropic")[0]).toEqual({
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
    });
    expect(Provider.models("openai").map((m) => m.id)).toEqual([
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6.1-terra",
      "gpt-6-luna",
    ]);
    expect(Provider.models("openrouter")).toEqual([]);
  });
});
