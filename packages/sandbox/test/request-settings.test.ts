// A request's settings: what the job's spec takes from the repo's and the workspace's configuration,
// as the Rust's `job_spec` reads it, typed and bounded. Each field is taken at its bound and refused
// one past it, or for its type.
import { describe, expect, it } from "@effect/vitest";
import * as J from "../src/job.ts";
import { requestOf, SETTINGS } from "./support/request.ts";

const withSettings = (more: Record<string, unknown>) =>
  J.decodeRequest({ ...requestOf("fix"), settings: { ...SETTINGS, ...more } });

describe("a request's settings", () => {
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
