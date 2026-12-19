// The job sandbox's two images (`packages/images`), as Containers the runner's object starts: built
// from their Dockerfiles at deploy, after `pnpm --filter @mergeloop/images bundle` made the program
// each one copies in. Both are Durable Object-managed: the object picks the image and its size at
// each start (`containerHandles.ts`).
//
// A Container's own environment would reach every start of its image, and so the job's agent. Each
// is declared through `declared`, which gives Alchemy a new object of three values it checked, and
// refuses at plan anything else it is handed: any other key (an environment, a build's secrets or
// arguments, an SSH key, an image), a key it cannot read as a plain value, another scheduling
// policy, another build context, or a Dockerfile that is not a file of its own image's directory.
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import * as Cloudflare from "@alchemy.run/cloudflare";

/**
 * The build context of both, the images' package: each Dockerfile copies from across it. Anchored
 * to this file, as Alchemy reads a relative path from the process's working directory.
 */
export const CONTEXT = fileURLToPath(new URL("../../../packages/images", import.meta.url));

/** What a declaration may say: that the object schedules it, and its image's source. */
const ALLOWED: ReadonlyArray<string | symbol> = ["schedulingPolicy", "context", "dockerfile"];

/** A declaration as `declared` hands it on: these three values, and nothing else. */
export interface Declared {
  readonly schedulingPolicy: "durable_object";
  readonly context: string;
  readonly dockerfile: string;
}

/** Each image's directory in the images' package: its Dockerfile is `<dir>/Dockerfile`. */
export type Dir = "jobbox" | "publisher";

/** Why `props` is not a declaration of image `dir`'s Container: none when it is. */
export const refusal = (props: unknown, dir: Dir): string | undefined => {
  if (dir !== "jobbox" && dir !== "publisher") return `names no image of the sandbox's`;
  if (
    typeof props !== "object" ||
    props === null ||
    types.isProxy(props) ||
    Object.getPrototypeOf(props) !== Object.prototype
  )
    return "is not a plain object";
  const extra = Reflect.ownKeys(props).filter((k) => !ALLOWED.includes(k));
  if (extra.length > 0) return `declares ${extra.map(String).join(", ")}`;
  for (const k of ALLOWED) {
    const d = Object.getOwnPropertyDescriptor(props, k);
    if (d === undefined || !("value" in d) || !d.enumerable) return `does not declare ${String(k)}`;
  }
  const { schedulingPolicy, context, dockerfile } = props as Record<string, unknown>;
  if (schedulingPolicy !== "durable_object") return "is not scheduled by its object";
  if (context !== CONTEXT) return "is not built from the images' package";
  if (dockerfile !== `${dir}/Dockerfile`) return `is not built from ${dir}/Dockerfile`;
  return undefined;
};

/** The declaration of image `dir`'s Container `id`, or the plan stopped. */
export const declared = (id: string, dir: Dir, props: unknown): Declared => {
  const why = refusal(props, dir);
  if (why !== undefined)
    throw new Error(`Container ${id} ${why}: the sandbox's images take nothing else`);
  return { schedulingPolicy: "durable_object", context: CONTEXT, dockerfile: `${dir}/Dockerfile` };
};

export const JOBBOX = declared("JobBox", "jobbox", {
  schedulingPolicy: "durable_object",
  context: CONTEXT,
  dockerfile: "jobbox/Dockerfile",
});

export const PUBLISHER = declared("Publisher", "publisher", {
  schedulingPolicy: "durable_object",
  context: CONTEXT,
  dockerfile: "publisher/Dockerfile",
});

export class JobBox extends Cloudflare.Container<JobBox>()("JobBox", JOBBOX) {}

export class Publisher extends Cloudflare.Container<Publisher>()("Publisher", PUBLISHER) {}

/** Both, as the runner's object binds them (`JobRunnerObject.implementation`). */
export const IMAGES = { jobbox: JobBox, publisher: Publisher } as const;
