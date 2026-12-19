// The job sandbox's two images (`packages/images`), as Containers the runner's object starts: built
// from their Dockerfiles at deploy, after `pnpm --filter @mergeloop/images bundle` made the program
// each one copies in. Both are Durable Object-managed: the object picks the image and its size at
// each start (`containerHandles.ts`).
//
// A Container's own environment would reach every start of its image, and so the job's agent. These
// are declared with nothing but where their image comes from, and `declared` refuses anything else
// at plan: no environment, no build secret or argument, no SSH key.
import * as Cloudflare from "@alchemy.run/cloudflare";

/** What a declaration may say: the image's source, and that the object schedules it. */
const ALLOWED: ReadonlySet<string> = new Set(["schedulingPolicy", "context", "dockerfile"]);

/** The declaration's keys that would put anything into the container but its image. */
export const refused = (props: object): ReadonlyArray<string> =>
  Object.entries(props).flatMap(([key, value]) =>
    ALLOWED.has(key) || value === undefined ? [] : [key],
  );

/** `props`, or the plan stopped: a Container of the sandbox declares its image and nothing else. */
export const declared = <P extends object>(id: string, props: P): P => {
  const keys = refused(props);
  if (keys.length > 0) {
    throw new Error(`Container ${id} declares ${keys.join(", ")}: the sandbox's images take none`);
  }
  return props;
};

/** The build context of both, the images' package: each Dockerfile copies from across it. */
const CONTEXT = "packages/images";

export const JOBBOX = declared("JobBox", {
  schedulingPolicy: "durable_object",
  context: CONTEXT,
  dockerfile: "jobbox/Dockerfile",
} as const);

export const PUBLISHER = declared("Publisher", {
  schedulingPolicy: "durable_object",
  context: CONTEXT,
  dockerfile: "publisher/Dockerfile",
} as const);

export class JobBox extends Cloudflare.Container<JobBox>()("JobBox", JOBBOX) {}

export class Publisher extends Cloudflare.Container<Publisher>()("Publisher", PUBLISHER) {}

/** Both, as the runner's object binds them (`JobRunnerObject.implementation`). */
export const IMAGES = { jobbox: JobBox, publisher: Publisher } as const;
