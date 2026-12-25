// `ROUTES` and `PATH_ARGS` as `crates/web/src/routes.rs` writes them, read from its source at test
// time: the evidence for every route, tool name, description and argument, byte for byte. And
// `Tool::listing` over them, mirrored line for line, for what the Rust serves as `tools/list`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export const read = (path: string): string => readFileSync(`${ROOT}${path}`, "utf8");

export type Ty =
  | { readonly kind: "Int" | "Str" | "Bool" | "Body" }
  | { readonly kind: "OneOf"; readonly values: ReadonlyArray<string> };

export interface RustArg {
  readonly name: string;
  readonly ty: Ty;
  readonly description: string;
  readonly required: boolean;
}

export type RustAgent =
  | {
      readonly _tag: "Tool";
      readonly name: string;
      readonly effect: "Reads" | "Writes" | "Destroys";
      readonly description: string;
      readonly args: ReadonlyArray<RustArg>;
    }
  | { readonly _tag: "Exempt"; readonly reason: string };

export interface RustRoute {
  readonly method: string;
  /** As axum writes it: `{id}`. */
  readonly path: string;
  readonly agent: RustAgent;
}

/** A Rust string literal at `s[i] === '"'`: its value, and where it ends. */
const literal = (s: string, i: number): [string, number] => {
  if (s[i] !== '"') throw new Error(`no string at ${s.slice(i, i + 40)}`);
  let out = "";
  let j = i + 1;
  while (s[j] !== '"') {
    if (s[j] === "\\") {
      const c = s[j + 1] as string;
      const escapes: Record<string, string> = { n: "\n", '"': '"', "\\": "\\", t: "\t" };
      const e = escapes[c];
      if (e === undefined) throw new Error(`escape \\${c}`);
      out += e;
      j += 2;
    } else {
      out += s[j];
      j++;
    }
  }
  return [out, j + 1];
};

const skipSpace = (s: string, i: number): number => {
  let j = i;
  while (/[\s,]/.test(s[j] ?? "")) j++;
  return j;
};

const SOURCE = read("crates/web/src/routes.rs");

/** The `const`s the table names, as `SIGN_IN`. */
const consts = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of SOURCE.matchAll(/const (\w+): &str =\s*/g)) {
    out[m[1] as string] = literal(SOURCE, (m.index as number) + m[0].length)[0];
  }
  return out;
};

const parseTy = (s: string): Ty => {
  const oneOf = /^OneOf\(&\[(.*)\]\)$/.exec(s);
  if (oneOf !== null) {
    return {
      kind: "OneOf",
      values: [...(oneOf[1] as string).matchAll(/"([^"]*)"/g)].map((m) => m[1] as string),
    };
  }
  if (s === "Int" || s === "Str" || s === "Bool" || s === "Body") return { kind: s };
  throw new Error(`Ty::${s}`);
};

/** `ROUTES`, in its order. */
export const ROUTES: ReadonlyArray<RustRoute> = (() => {
  const named = consts();
  const table = SOURCE.slice(
    SOURCE.indexOf("pub(crate) static ROUTES"),
    SOURCE.indexOf("pub(crate) fn router"),
  );
  const starts = [...table.matchAll(/route!\((\w+) "([^"]+)",/g)];
  return starts.map((m, k) => {
    const end = starts[k + 1]?.index ?? table.length;
    const seg = table.slice((m.index as number) + m[0].length, end);
    const tool = /tool!\("(\w+)", (\w+),\s*/.exec(seg);
    let agent: RustAgent;
    if (tool !== null) {
      let [description, i] = literal(seg, (tool.index as number) + tool[0].length);
      const args: Array<RustArg> = [];
      for (;;) {
        i = skipSpace(seg, i);
        const a = /^(arg|opt)\("(\w+)", Ty::(\w+(?:\(&\[[^\]]*\]\))?), /.exec(seg.slice(i));
        if (a === null) break;
        const [d, next] = literal(seg, i + a[0].length);
        args.push({
          name: a[2] as string,
          ty: parseTy(a[3] as string),
          description: d,
          required: a[1] === "arg",
        });
        i = seg.indexOf(")", next) + 1;
      }
      agent = {
        _tag: "Tool",
        name: tool[1] as string,
        effect: tool[2] as "Reads" | "Writes" | "Destroys",
        description,
        args,
      };
      description = "";
    } else {
      const ex = /Agent::Exempt\(\s*/.exec(seg);
      if (ex === null) throw new Error(`neither a tool nor exempt: ${m[2]}`);
      const at = (ex.index as number) + ex[0].length;
      const reason =
        seg[at] === '"' ? literal(seg, at)[0] : named[(/^\w+/.exec(seg.slice(at)) ?? [""])[0]];
      if (reason === undefined) throw new Error(`no reason for ${m[2]}`);
      agent = { _tag: "Exempt", reason };
    }
    return { method: m[1] as string, path: m[2] as string, agent };
  });
})();

/** `PATH_ARGS`: (param, argument, type, description). */
export const PATH_ARGS: ReadonlyArray<{
  readonly param: string;
  readonly name: string;
  readonly ty: Ty;
  readonly description: string;
}> = (() => {
  const block = SOURCE.slice(SOURCE.indexOf("pub(crate) static PATH_ARGS"));
  const body = block.slice(0, block.indexOf("];"));
  return [...body.matchAll(/\(\s*"(\w+)",\s*"(\w+)",\s*Ty::(\w+),\s*/g)].map((m) => ({
    param: m[1] as string,
    name: m[2] as string,
    ty: parseTy(m[3] as string),
    description: literal(body, (m.index as number) + m[0].length)[0],
  }));
})();

const tySchema = (ty: Ty, description: string): Record<string, unknown> => {
  switch (ty.kind) {
    case "Int":
      return { type: "integer", description };
    case "Str":
      return { type: "string", description };
    case "Bool":
      return { type: "boolean", description };
    case "OneOf":
      return { type: "string", enum: ty.values, description };
    case "Body":
      return { type: "object", description };
  }
};

/** `Route::path_args`. */
export const rustPathArgs = (route: RustRoute) =>
  route.path
    .split("/")
    .flatMap((s) => (s.startsWith("{") && s.endsWith("}") ? [s.slice(1, -1)] : []))
    .filter((p) => p !== "name")
    .map((p) => {
      const arg = PATH_ARGS.find((a) => a.param === p);
      if (arg === undefined) throw new Error(`no argument for {${p}}`);
      return arg;
    });

/** `Tool::listing`, as JSON values; serde_json sorts the keys when it writes them. */
/**
 * Where a description differs from the Rust's on purpose, each a whole sentence replaced, a tool's
 * one or more: what the Rust says, and what this table says in its place. The owner rule (`@mergeloop/handlers`'
 * `owners.ts`) is the TypeScript's alone, so its routes say who may call them now.
 */
const RUST_WHO = "Needs a MergeLoop sign-in.";
const OWNER_WHO =
  "Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.";
/** A sentence of the Rust's description, and what this table says in its place. */
export interface Replaced {
  readonly rust: string;
  readonly ours: string;
}

export const INTENDED: Readonly<Record<string, ReadonlyArray<Replaced>>> = Object.fromEntries(
  [
    "set_repo_defaults",
    "set_api_key",
    "delete_api_key",
    "start_chatgpt_login",
    "delete_chatgpt_login",
    "poll_chatgpt_login",
    "set_review_settings",
    "start_checkout",
    "open_billing_portal",
    "free_seat",
  ]
    .map((name): readonly [string, ReadonlyArray<Replaced>] => [
      name,
      [{ rust: RUST_WHO, ours: OWNER_WHO }],
    ])
    .concat([
      // A review's post given up holds its PR, a need of its own: the TypeScript's alone.
      [
        "next_need",
        [
          {
            rust: "What a PR needs next from the agent that queued it, one need at a time: `needs` is `queue`, `wait`, `threads` (work its unresolved review threads), `changes` (a required reviewer asked for changes), `draft`, `review_failed` (the agent's review failed: retry it as the PR's author with `retry_agent_review` unless it went over its turns, or a human reviews the PR), `human` (it waits on one), `ejected`, `removed`, `merged` or `off` (its repo's queue does not run).",
            ours: "What a PR needs next from the agent that queued it, one need at a time: `needs` is `queue`, `wait`, `threads` (work its unresolved review threads), `changes` (a required reviewer asked for changes), `draft`, `review_failed` (the agent's review failed: retry it as the PR's author with `retry_agent_review` unless it refused the PR or ran out of its time or turns, or a human reviews the PR; or MergeLoop gave up posting its review: its author posts it again with `retry_agent_review`, or pushes), `human` (it waits on one), `ejected`, `removed`, `merged` or `off` (its repo's queue does not run).",
          },
        ],
      ],
      // People's replies to a review held by MergeLoop's pace: the TypeScript's alone.
      [
        "get_agent_review",
        [
          {
            rust: "`status` is `changes` while it waits for the author, `asks` while it waits for a human's answers, `failed` when the agent could not review or its review could not be kept (`error` says why: its author may retry it with `retry_agent_review`, or a human reviews the PR on GitHub; a review with `ran_out` reached its time (`time`) or turns (`turns`), which a retry on the same budget reaches again, so it is not retried, and a later head on the same budget fails the same way without running; `refused` says the agent does not review this PR at all, as one from a fork or too large, so no retry is offered: it is split, or a human reviews it), and `approved` once the author resolved every thread, or nothing held the PR.",
            ours: "`status` is `changes` while it waits for the author, `asks` while it waits for a human's answers, `failed` when the agent could not review or its review could not be kept (`error` says why: its author may retry it with `retry_agent_review`, or a human reviews the PR on GitHub; a review with `ran_out` reached its time (`time`) or turns (`turns`), which a run on the same budget reaches again, so it is not run again, and a later head on the same budget fails the same way without running; `refused` says the agent does not review this PR at all, as one from a fork or too large, so it is not run again: it is split, or a human reviews it), and `approved` once the author resolved every thread, or nothing held the PR. A review the agent cannot run again whose post MergeLoop gave up holds the PR until its author posts it again with `retry_agent_review`, which runs nothing, or pushes to have it reviewed again. `replies_held`, present only while people's replies to the review are kept and not yet read, says until when (`until`) and why: `held` while MergeLoop paces the reading of replies (its share of this minute spent, or the installation's GitHub allowance low), `backed_off` while this PR's replies cost more than one PR's share and wait their turn.",
          },
        ],
      ],
      // The TypeScript's own in this description: a review's given-up post owed again by its
      // author's retry, and a retry kept to the branch the PR merges into.
      [
        "retry_agent_review",
        [
          {
            rust: "Retry a failed automatic review of the current pull request head.",
            ours: "Retry a failed automatic review of the current pull request head, or, for a review it cannot run again whose post MergeLoop gave up, post that review again without running it, while the pull request is open and queued. Neither is done for a review made for another branch than the pull request merges into now: a review is of a pull request on the branch it merges into, and a push has it reviewed for this one.",
          },
          {
            rust: "A review the agent refused (a fork, or too large) or one that ran out of its time or turns is not retried, as a retry gives the same answer: the answer says why.",
            ours: "A review the agent refused (a fork, or too large) or one that ran out of its time or turns is not run again, as a run gives the same answer, which says why: only its post, where MergeLoop gave it up, is posted again.",
          },
        ],
      ],
    ]),
);

/** The Rust's description of `name`, with its intended difference made. */
export const intended = (name: string, rust: string): string =>
  (INTENDED[name] ?? []).reduce((text, d) => text.replace(d.rust, d.ours), rust);

/** A tool's listing as the Rust's MCP server lists it, its intended differences made. */
export const rustListing = (route: RustRoute): unknown => {
  if (route.agent._tag !== "Tool") throw new Error("not a tool");
  const tool = route.agent;
  const takesRepo = route.path.includes("{owner}") || tool.args.some((a) => a.name === "repo");
  const properties: Record<string, unknown> = {};
  const required: Array<string> = [];
  for (const p of rustPathArgs(route)) {
    properties[p.name] = tySchema(p.ty, p.description);
    if (!(p.param === "id" && takesRepo)) required.push(p.name);
  }
  for (const a of tool.args) {
    properties[a.name] = tySchema(a.ty, a.description);
    if (a.required) required.push(a.name);
  }
  const annotations =
    tool.effect === "Reads"
      ? { readOnlyHint: true }
      : tool.effect === "Writes"
        ? { readOnlyHint: false, destructiveHint: false }
        : { readOnlyHint: false, destructiveHint: true };
  return {
    name: tool.name,
    description: intended(tool.name, tool.description),
    inputSchema: { type: "object", properties, required },
    annotations,
  };
};

/** The tools the README lists between its `<!-- tools` markers, in its order. */
export const readmeTools = (): ReadonlyArray<string> => {
  const readme = read("README.md");
  const table = readme.slice(readme.indexOf("<!-- tools:"), readme.indexOf("<!-- /tools -->"));
  return table.split("\n").flatMap((l) => {
    const m = /^\| `([^`]+)`/.exec(l);
    return m === null ? [] : [m[1] as string];
  });
};

/** An Effect path, `:id`, as axum writes it, `{id}`. */
export const axumPath = (path: string): string => path.replace(/:(\w+)/g, "{$1}");
