// The sandbox's two Containers, as the stack declares them: each its image's source and nothing
// else, refused at plan otherwise; each built from a Dockerfile in its context, from the repo's root.
import { existsSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { declared, IMAGES, JOBBOX, PUBLISHER, refused } from "../src/Images.ts";

const root = (path: string) => new URL(`../../../${path}`, import.meta.url);

describe("the sandbox's Containers", () => {
  it("declare their image's source alone, scheduled by the runner's object", () => {
    for (const props of [JOBBOX, PUBLISHER]) {
      expect(refused(props)).toEqual([]);
      expect(props.schedulingPolicy).toBe("durable_object");
    }
  });

  it("each build from a Dockerfile that is in its context, from the repo's root", () => {
    for (const props of [JOBBOX, PUBLISHER]) {
      expect(existsSync(root(`${props.context}/${props.dockerfile}`)), props.dockerfile).toBe(true);
    }
  });

  it("are bound as the runner's two images, by the ids their images are keyed by", () => {
    expect(IMAGES.jobbox["~alchemy/Id"]).toBe("JobBox");
    expect(IMAGES.publisher["~alchemy/Id"]).toBe("Publisher");
  });
});

describe("a Container's declaration, at plan", () => {
  const base = { schedulingPolicy: "durable_object", context: "c", dockerfile: "d" };

  it("is refused for an environment, declared or secret, a build's secret or argument, or SSH", () => {
    const cases: ReadonlyArray<[string, object]> = [
      ["env", { env: { A: "1" } }],
      ["env", { env: {} }],
      ["environmentVariables", { environmentVariables: [{ name: "A", value: "1" }] }],
      ["secrets", { secrets: [{ name: "A", type: "env", secret: "s" }] }],
      ["build", { build: { secrets: { A: "fake-secret-value" } } }],
      ["build", { build: { args: { A: "1" } } }],
      ["ssh", { ssh: { enabled: true } }],
      ["authorizedKeys", { authorizedKeys: [] }],
      ["image", { image: "node:24-slim" }],
    ];
    for (const [key, extra] of cases) {
      expect(refused({ ...base, ...extra }), key).toEqual([key]);
      expect(() => declared("JobBox", { ...base, ...extra }), key).toThrow(
        `Container JobBox declares ${key}`,
      );
    }
  });

  it("names every key it refuses, and passes a key left undefined", () => {
    expect(refused({ ...base, env: { A: "1" }, secrets: [], ssh: undefined })).toEqual([
      "env",
      "secrets",
    ]);
    const props = { ...base, env: undefined };
    expect(declared("Publisher", props)).toBe(props);
  });
});
