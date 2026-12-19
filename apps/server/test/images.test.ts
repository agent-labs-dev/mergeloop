// The sandbox's two Containers, as the stack declares them: each its image's source and nothing
// else, refused at plan otherwise; each built from its own Dockerfile, in the images' package.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { CONTEXT, declared, IMAGES, JOBBOX, PUBLISHER, refusal } from "../src/Images.ts";

const IMAGES_DIR = fileURLToPath(new URL("../../../packages/images", import.meta.url));

describe("the sandbox's Containers", () => {
  it("are built from the images' package, each from its own Dockerfile, by the runner's object", () => {
    expect(CONTEXT).toBe(IMAGES_DIR);
    expect(JOBBOX).toEqual({
      schedulingPolicy: "durable_object",
      context: IMAGES_DIR,
      dockerfile: "jobbox/Dockerfile",
    });
    expect(PUBLISHER).toEqual({
      schedulingPolicy: "durable_object",
      context: IMAGES_DIR,
      dockerfile: "publisher/Dockerfile",
    });
    for (const props of [JOBBOX, PUBLISHER])
      expect(existsSync(`${props.context}/${props.dockerfile}`), props.dockerfile).toBe(true);
  });

  it("are bound as the runner's two images, by the ids their images are keyed by", () => {
    expect(IMAGES.jobbox["~alchemy/Id"]).toBe("JobBox");
    expect(IMAGES.publisher["~alchemy/Id"]).toBe("Publisher");
  });
});

describe("a Container's declaration, at plan", () => {
  const base = () => ({
    schedulingPolicy: "durable_object",
    context: CONTEXT,
    dockerfile: "jobbox/Dockerfile",
  });

  it("names one of the sandbox's two images", () => {
    expect(refusal(base(), "jobbox")).toBeUndefined();
    expect(refusal({ ...base(), dockerfile: "publisher/Dockerfile" }, "publisher")).toBeUndefined();
    for (const dir of ["", ".", "..", "jobbox/..", "stub"])
      expect(refusal({ ...base(), dockerfile: `${dir}/Dockerfile` }, dir as never), dir).toBe(
        "names no image of the sandbox's",
      );
  });

  it("hands on a new object of its three values alone", () => {
    const props = base();
    const out = declared("JobBox", "jobbox", props);
    expect(out).toEqual(props);
    expect(out).not.toBe(props);
  });

  it("is refused for any other key, an environment, a build's secrets, SSH or an image among them", () => {
    const keys: ReadonlyArray<[string, unknown]> = [
      ["env", { A: "1" }],
      ["env", {}],
      ["env", undefined],
      ["environmentVariables", [{ name: "A", value: "1" }]],
      ["secrets", [{ name: "A", type: "env", secret: "s" }]],
      ["build", { secrets: { A: "fake-secret-value" } }],
      ["build", { args: { A: "1" } }],
      ["ssh", { enabled: true }],
      ["authorizedKeys", []],
      ["image", "node:24-slim"],
      ["main", "./program.ts"],
    ];
    for (const [key, value] of keys) {
      expect(refusal({ ...base(), [key]: value }, "jobbox"), key).toBe(`declares ${key}`);
      expect(() => declared("JobBox", "jobbox", { ...base(), [key]: value }), key).toThrow(
        `Container JobBox declares ${key}`,
      );
    }
    const symbol = Symbol("env");
    expect(refusal({ ...base(), [symbol]: { A: "1" } }, "jobbox")).toBe("declares Symbol(env)");
  });

  it("is refused for a key it cannot read as its own plain value", () => {
    const hidden = base();
    Object.defineProperty(hidden, "env", { value: { A: "1" }, enumerable: false });
    expect(refusal(hidden, "jobbox")).toBe("declares env");
    const inherited = Object.assign(Object.create({ env: { A: "1" } }), base());
    expect(refusal(inherited, "jobbox")).toBe("is not a plain object");
    const getter = { schedulingPolicy: "durable_object", context: CONTEXT } as Record<
      string,
      unknown
    >;
    Object.defineProperty(getter, "dockerfile", {
      get: () => "jobbox/Dockerfile",
      enumerable: true,
    });
    expect(refusal(getter, "jobbox")).toBe("does not declare dockerfile");
    const unlisted = { schedulingPolicy: "durable_object", context: CONTEXT } as Record<
      string,
      unknown
    >;
    Object.defineProperty(unlisted, "dockerfile", {
      value: "jobbox/Dockerfile",
      enumerable: false,
    });
    expect(refusal(unlisted, "jobbox")).toBe("does not declare dockerfile");
    for (const not of [null, "props", [], new Map()])
      expect(refusal(not, "jobbox")).toBe("is not a plain object");
    // A Proxy answers each read as it likes: never taken for the object it shows.
    expect(refusal(new Proxy(base(), {}), "jobbox")).toBe("is not a plain object");
  });

  it("is refused for another scheduling, another context, or another Dockerfile", () => {
    const cases: ReadonlyArray<[Record<string, unknown>, string]> = [
      [{ schedulingPolicy: "default" }, "is not scheduled by its object"],
      [{ schedulingPolicy: "regional" }, "is not scheduled by its object"],
      [{ context: "." }, "is not built from the images' package"],
      [{ context: "packages/images" }, "is not built from the images' package"],
      [{ context: `${CONTEXT}/..` }, "is not built from the images' package"],
      [{ dockerfile: "Dockerfile" }, "is not built from jobbox/Dockerfile"],
      [{ dockerfile: "publisher/Dockerfile" }, "is not built from jobbox/Dockerfile"],
      [{ dockerfile: "jobbox/../Dockerfile" }, "is not built from jobbox/Dockerfile"],
      [{ dockerfile: { content: "FROM scratch" } }, "is not built from jobbox/Dockerfile"],
      [{ dockerfile: undefined }, "is not built from jobbox/Dockerfile"],
    ];
    for (const [over, why] of cases)
      expect(refusal({ ...base(), ...over }, "jobbox"), JSON.stringify(over)).toBe(why);
    const { dockerfile: _, ...missing } = base();
    expect(refusal(missing, "jobbox")).toBe("does not declare dockerfile");
  });
});
