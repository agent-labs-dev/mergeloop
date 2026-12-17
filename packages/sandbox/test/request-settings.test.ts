// A request's settings: what the job's spec takes from the repo's and the workspace's configuration,
// as the Rust's `job_spec` reads it, typed and bounded. Each field is taken at its bound and refused
// one past it, or for its type.
import { describe, expect, it } from "@effect/vitest";
import * as J from "../src/job.ts";
import { requestOf, SETTINGS } from "./support/request.ts";

const withSettings = (more: Record<string, unknown>) =>
  J.decodeRequest({ ...requestOf("fix"), settings: { ...SETTINGS, ...more } });

describe("a request's settings", () => {
  it("are bounded as their body says, in bytes of UTF-8", () => {
    expect([J.MODEL_MAX, J.EFFORT_MAX, J.VERIFY_MAX, J.COMMAND_MAX, J.URL_MAX]).toEqual([
      256, 64, 32, 4096, 2048,
    ]);
    // A command of three-byte characters is held to its bytes, not its code units.
    const at = "漢".repeat(Math.floor(J.COMMAND_MAX / 3));
    expect(withSettings({ verify: [at] })._tag).toBe("Request");
    expect(withSettings({ verify: [`${at}漢`] })).toEqual({
      _tag: "Invalid",
      reason: "settings.verify",
    });
  });

  it("hold no NUL and no lone surrogate, and name a model and an effort as one argument's value", () => {
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ verify: ["make\u0000test"] }, "settings.verify"],
      [{ verify: ["make \ud800"] }, "settings.verify"],
      [{ model: "-m" }, "settings.model"],
      [{ model: "a model" }, "settings.model"],
      [{ model: "m\nx" }, "settings.model"],
      [{ model: "m\u0000" }, "settings.model"],
      [{ effort: "-high" }, "settings.effort"],
      [{ effort: "hi\ngh" }, "settings.effort"],
      [{ settingsUrl: "https://" }, "settings.settingsUrl"],
      [{ settingsUrl: "https://mergeloop.test/a b" }, "settings.settingsUrl"],
      [{ settingsUrl: "https://mergeloop.test/\u0000" }, "settings.settingsUrl"],
      [{ settingsUrl: "ftp://mergeloop.test/acme" }, "settings.settingsUrl"],
    ];
    for (const [more, reason] of refused)
      expect(withSettings(more), JSON.stringify(more)).toEqual({ _tag: "Invalid", reason });
    for (const ok of [
      { model: "anthropic/claude-sonnet-5-5" },
      { model: "gpt-5.5" },
      { effort: "xhigh" },
      { verify: ["make test\nmake lint"] },
    ])
      expect(withSettings(ok)._tag, JSON.stringify(ok)).toBe("Request");
  });

  it("are taken for every provider, and at every bound", () => {
    for (const provider of ["anthropic", "openai", "openrouter"])
      expect(withSettings({ provider })._tag).toBe("Request");
    expect(
      withSettings({
        model: "m".repeat(J.MODEL_MAX),
        effort: "e".repeat(J.EFFORT_MAX),
        verify: Array.from({ length: J.VERIFY_MAX }, () => "v"),
        settingsUrl: `https://${"u".repeat(J.URL_MAX - 8)}`,
      })._tag,
    ).toBe("Request");
    expect(withSettings({ verify: ["c".repeat(J.COMMAND_MAX)] })._tag).toBe("Request");
    expect(withSettings({ settingsUrl: null })._tag).toBe("Request");
  });

  it("name a ChatGPT plan only for OpenAI's models, which only Codex's backend calls", () => {
    expect(withSettings({ provider: "openai", onPlan: true })._tag).toBe("Request");
    for (const provider of ["anthropic", "openrouter"])
      expect(withSettings({ provider, onPlan: true }), provider).toEqual({
        _tag: "Invalid",
        reason: "settings.onPlan",
      });
    for (const provider of ["anthropic", "openai", "openrouter"])
      expect(withSettings({ provider, onPlan: false })._tag, provider).toBe("Request");
    const { onPlan: _, ...without } = SETTINGS;
    expect(J.decodeRequest({ ...requestOf("fix"), settings: without })).toEqual({
      _tag: "Invalid",
      reason: "settings",
    });
  });

  it("are refused one field at a time", () => {
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ provider: "gemini" }, "settings.provider"],
      [{ model: "" }, "settings.model"],
      [{ model: "m".repeat(J.MODEL_MAX + 1) }, "settings.model"],
      [{ effort: "" }, "settings.effort"],
      [{ effort: "e".repeat(J.EFFORT_MAX + 1) }, "settings.effort"],
      [{ verify: "make" }, "settings.verify"],
      [{ verify: [""] }, "settings.verify"],
      [{ verify: [1] }, "settings.verify"],
      [{ verify: ["c".repeat(J.COMMAND_MAX + 1)] }, "settings.verify"],
      [{ verify: Array.from({ length: J.VERIFY_MAX + 1 }, () => "v") }, "settings.verify"],
      [{ settingsUrl: "http://mergeloop.test/acme/settings" }, "settings.settingsUrl"],
      [{ settingsUrl: "" }, "settings.settingsUrl"],
      [{ settingsUrl: `https://${"u".repeat(J.URL_MAX - 7)}` }, "settings.settingsUrl"],
      [{ onPlan: "yes" }, "settings.onPlan"],
      [{ onPlan: null }, "settings.onPlan"],
      [{ extra: 1 }, "settings"],
    ];
    for (const [more, reason] of refused)
      expect(withSettings(more), JSON.stringify(more).slice(0, 80)).toEqual({
        _tag: "Invalid",
        reason,
      });
    const { settings: _, ...without } = requestOf("fix");
    expect(J.decodeRequest(without)).toEqual({ _tag: "Invalid", reason: "fields" });
    expect(J.decodeRequest({ ...requestOf("fix"), settings: null })).toEqual({
      _tag: "Invalid",
      reason: "settings",
    });
  });
});
