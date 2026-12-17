// A dev stack's seams over HTTP: the values a queue's call to GitHub or its sandbox carries, and
// what comes back, as JSON and back again. Only a dev stack's object forwards its seams
// (`DevSeams.ts`); a deployment never reaches this.
//
// JSON keeps plain data. The rest is tagged under a key no GitHub field has, `$`:
// - `undefined` and an `Option`;
// - a `DateTime`, a `RepoName`, and a commit's `Checks`, rebuilt by `Checks.make`;
// - the seams' errors, each by its own schema, and a spent budget (`GitHubBudgetExceeded`) by its
//   own tag and limit, never as the `GitHubFailed` it extends;
// A value of any other class is refused, so a call that would lose something fails loudly.
import { RepoName } from "@mergeloop/core";
import {
  Checks,
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
} from "@mergeloop/github";
import { NotPorted, SandboxError, SandboxNotYet } from "@mergeloop/queue";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const ERRORS = {
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  NotPorted,
  SandboxError,
  SandboxNotYet,
} as const;
type ErrorTag = keyof typeof ERRORS;

/** A value this wire cannot carry: a defect of the caller, never a GitHub answer. */
export class Uncarried extends Error {}

const isErrorTag = (tag: unknown): tag is ErrorTag =>
  typeof tag === "string" && Object.hasOwn(ERRORS, tag);

/** `value` as JSON-safe data. */
export const encode = (value: unknown): unknown => {
  if (value === undefined) return { $: "undefined" };
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol")
      throw new Uncarried(`a ${typeof value}`);
    return value;
  }
  if (Array.isArray(value)) return value.map(encode);
  if (Option.isOption(value))
    return { $: "Option", some: Option.isSome(value) ? [encode(value.value)] : [] };
  if (DateTime.isDateTime(value)) return { $: "DateTime", ms: DateTime.toEpochMillis(value) };
  if (value instanceof RepoName) return { $: "RepoName", name: value.toString() };
  if (value instanceof Checks.Checks)
    return {
      $: "Checks",
      byName: encode([...value.byName]),
      skipped: [...value.skipped],
      workflowsRunning: encode(value.workflowsRunning),
      reruns: [...value.reruns],
    };
  // Before the errors: it has `GitHubFailed`'s tag, and is the caller's stop signal.
  if (value instanceof GitHubBudgetExceeded)
    return { $: "GitHubBudgetExceeded", limit: value.limit };
  const tag = (value as { readonly _tag?: unknown })._tag;
  if (isErrorTag(tag) && value instanceof ERRORS[tag]) {
    // Another class with the tag would cross as its parent and lose what it is.
    if (Object.getPrototypeOf(value) !== ERRORS[tag].prototype)
      throw new Uncarried(
        `a ${Object.getPrototypeOf(value)?.constructor?.name ?? "subclass"} of ${tag}`,
      );
    const schema = ERRORS[tag] as unknown as Schema.Codec<unknown, unknown>;
    return { $: "Error", tag, fields: Schema.encodeSync(schema)(value) };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw new Uncarried(`an instance of ${proto?.constructor?.name ?? "a class"}`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "$") throw new Uncarried("a field named $");
    out[k] = encode(v);
  }
  return out;
};

/** What `encode` made, as it was. */
export const decode = (json: unknown): unknown => {
  if (json === null || typeof json !== "object") return json;
  if (Array.isArray(json)) return json.map(decode);
  const o = json as Record<string, unknown>;
  switch (o.$) {
    case undefined:
      return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, decode(v)]));
    case "undefined":
      return undefined;
    case "Option": {
      const some = o.some as ReadonlyArray<unknown>;
      return some.length === 0 ? Option.none() : Option.some(decode(some[0]));
    }
    case "DateTime":
      return DateTime.makeUnsafe(o.ms as number);
    case "RepoName":
      return Option.getOrThrow(RepoName.parse(o.name as string));
    case "Checks":
      return Checks.Checks.make({
        byName: decode(o.byName) as ReadonlyArray<readonly [string, Checks.CheckState]>,
        skipped: o.skipped as ReadonlyArray<string>,
        workflowsRunning: decode(o.workflowsRunning) as Option.Option<boolean>,
        reruns: o.reruns as ReadonlyArray<readonly [string, number]>,
      });
    case "GitHubBudgetExceeded":
      return new GitHubBudgetExceeded(o.limit as number);
    case "Error": {
      if (!isErrorTag(o.tag)) throw new Uncarried(`an error ${String(o.tag)}`);
      const schema = ERRORS[o.tag] as unknown as Schema.Codec<unknown, unknown>;
      return Schema.decodeUnknownSync(schema)(o.fields);
    }
    default:
      throw new Uncarried(`a tag ${String(o.$)}`);
  }
};

/** A call over the wire: which seam, which method, its arguments. */
export interface WireCall {
  readonly seam: "github" | "sandbox";
  readonly method: string;
  readonly args: unknown;
  /** The repository whose object calls: each test's fakes answer their own repository's. */
  readonly repoId?: number;
}

/** Its answer: a value, an error of the seam's, or a defect's message. */
export type WireAnswer =
  | { readonly ok: unknown }
  | { readonly err: unknown }
  | { readonly die: string };
