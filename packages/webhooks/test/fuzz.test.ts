// `readPayload` against `JSON.parse`, on seeded random deliveries: generated ones, every
// truncation of a rich one, and byte mutations of it. Not in the Rust suite. The reference is
// `JSON.parse` over strict UTF-8, refusing what serde_json refuses and `JSON.parse` takes (a lone
// surrogate escape, more than 127 levels, a number out of range), then the fields read as
// `Value`'s accessors read them. Numbers are generated so that `JSON.parse`'s value tells what
// was written (no `1.0`, no `1e2`): those are in `table.test.ts`, against serde_json itself.
import { describe, expect, it } from "vitest";
import { MAX_DEPTH, OTHER, type Slot } from "../src/json.ts";
import { MAX_SUITE_PRS, type Payload, readPayload } from "../src/payload.ts";

const enc = new TextEncoder();
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [k: string]: Json };

const isObject = (v: unknown): v is { readonly [k: string]: Json } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Whether serde_json would refuse text `JSON.parse` took: read from the text, not the tree, as a
 * key given twice hides its first value from the tree but not from serde_json. A lone surrogate
 * escape, more than `MAX_DEPTH` levels, a number out of range.
 */
const serdeRefuses = (text: string): boolean => {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let pendingHigh = false;
      for (i++; text[i] !== '"'; i++) {
        if (text[i] !== "\\") {
          if (pendingHigh) return true;
          continue;
        }
        i++;
        if (text[i] !== "u") {
          if (pendingHigh) return true;
          continue;
        }
        const unit = Number.parseInt(text.slice(i + 1, i + 5), 16);
        i += 4;
        const high = unit >= 0xd800 && unit <= 0xdbff;
        const low = unit >= 0xdc00 && unit <= 0xdfff;
        if (low !== pendingHigh) return true;
        pendingHigh = high;
      }
      if (pendingHigh) return true;
    } else if (c === "[" || c === "{") {
      depth++;
      if (depth > MAX_DEPTH) return true;
    } else if (c === "]" || c === "}") {
      depth--;
    } else if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) {
      const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
      if (m && !Number.isFinite(Number(m[0]))) return true;
      i += (m?.[0].length ?? 1) - 1;
    }
  }
  return false;
};

const at = (v: Json | undefined, ...path: ReadonlyArray<string>): Json | undefined => {
  let cur = v;
  for (const k of path) cur = isObject(cur) && Object.hasOwn(cur, k) ? cur[k] : undefined;
  return cur;
};

/** As a slot reads it. */
const slotOf = (v: Json | undefined): Slot => {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number")
    return Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0) ? v : OTHER;
  return OTHER;
};

/** As a slot of no room for text reads it (ids, numbers, a push's flags): only `""` fits. */
const numberSlotOf = (v: Json | undefined): Slot =>
  typeof v === "string" && v !== "" ? OTHER : slotOf(v);

const reference = (body: Uint8Array): Payload | undefined => {
  let text: string;
  let tree: Json;
  try {
    text = strict.decode(body);
    tree = JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
  if (serdeRefuses(text)) return undefined;
  const root = isObject(tree) ? tree : {};
  const prs = at(root, "check_suite", "pull_requests");
  return {
    action: slotOf(at(root, "action")),
    ref: slotOf(at(root, "ref")),
    sha: slotOf(at(root, "sha")),
    installationId: numberSlotOf(at(root, "installation", "id")),
    repoId: numberSlotOf(at(root, "repository", "id")),
    fullName: slotOf(at(root, "repository", "full_name")),
    defaultBranch: slotOf(at(root, "repository", "default_branch")),
    prNumber: numberSlotOf(at(root, "pull_request", "number")),
    prState: slotOf(at(root, "pull_request", "state")),
    headSha: slotOf(at(root, "pull_request", "head", "sha")),
    headRepo: slotOf(at(root, "pull_request", "head", "repo", "full_name")),
    label: slotOf(at(root, "label", "name")),
    prUpdatedAt: slotOf(at(root, "pull_request", "updated_at")),
    labelFrom: slotOf(at(root, "changes", "name", "from")),
    checkRunSha: slotOf(at(root, "check_run", "head_sha")),
    suiteSha: slotOf(at(root, "check_suite", "head_sha")),
    suitePrs: Array.isArray(prs)
      ? prs
          .map((p) => numberSlotOf(at(p, "number")))
          .filter((n): n is number => typeof n === "number")
          .slice(0, MAX_SUITE_PRS)
      : [],
    workflowSha: slotOf(at(root, "workflow_run", "head_sha")),
    reviewState: slotOf(at(root, "review", "state")),
    reviewCommit: slotOf(at(root, "review", "commit_id")),
    reviewBody: slotOf(at(root, "review", "body")),
    reviewLogin: slotOf(at(root, "review", "user", "login")),
    reviewUserType: slotOf(at(root, "review", "user", "type")),
    commentBody: slotOf(at(root, "comment", "body")),
    commentLogin: slotOf(at(root, "comment", "user", "login")),
    commentUserType: slotOf(at(root, "comment", "user", "type")),
    issueNumber: numberSlotOf(at(root, "issue", "number")),
    issuePrUrl: slotOf(at(root, "issue", "pull_request", "url")),
    senderLogin: slotOf(at(root, "sender", "login")),
    senderType: slotOf(at(root, "sender", "type")),
  };
};

/** A seeded generator: the same deliveries every run. */
const random = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
};

const KEYS = [
  "forced",
  "created",
  "deleted",
  "action",
  "ref",
  "sha",
  "installation",
  "id",
  "repository",
  "full_name",
  "default_branch",
  "commits",
  "added",
  "removed",
  "modified",
  "pull_request",
  "number",
  "state",
  "head",
  "repo",
  "label",
  "name",
  "updated_at",
  "changes",
  "from",
  "check_run",
  "head_sha",
  "check_suite",
  "pull_requests",
  "workflow_run",
  "__proto__",
  "constructor",
  "toString",
  "extra",
  "",
];
const STRINGS = [
  "",
  "labeled",
  "synchronize",
  "open",
  "o/r",
  "fork/r",
  "main",
  "refs/heads/main",
  ".mergeloop/mergeloop.yml",
  ".mergepatrol/mergepatrol.yml",
  "héllo ☃ 😀",
  'a\nb\tc"d\\e/f\bg\fh\ri\u0000j',
  "\\u0041",
  "\ud800",
  "\udc00x",
];

const generate = (rand: () => number) => {
  const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(rand() * xs.length)] as T;
  const literal = (s: string): string => {
    let out = '"';
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      const escaped = code < 0x20 || code === 0x22 || code === 0x5c || rand() < 0.15;
      if (code >= 0xd800 && code <= 0xdfff) {
        // A surrogate is written escaped: raw, it is no UTF-8.
        out += `\\u${code.toString(16).padStart(4, "0")}`;
      } else if (!escaped) out += s[i];
      else if (code === 0x22) out += '\\"';
      else if (code === 0x5c) out += "\\\\";
      else if (code === 0x2f && rand() < 0.5) out += "\\/";
      else out += `\\u${code.toString(16).padStart(4, "0")}`;
    }
    return `${out}"`;
  };
  const number = () =>
    pick([
      () => String(Math.floor(rand() * 1000)),
      () => "0",
      () => "-0",
      () => String(-1 - Math.floor(rand() * 1000)),
      () => `${Math.floor(rand() * 100)}.${1 + Math.floor(rand() * 98)}5`,
      () => "9007199254740991",
      () => "9007199254740993",
    ])();
  const value = (depth: number): string => {
    const kind = Math.floor(rand() * (depth >= 4 ? 5 : 7));
    if (kind === 0) return "null";
    if (kind === 1) return rand() < 0.5 ? "true" : "false";
    if (kind === 2) return number();
    if (kind <= 4) return literal(pick(STRINGS));
    if (kind === 5) {
      const n = Math.floor(rand() * 5);
      return `[${Array.from({ length: n }, () => value(depth + 1)).join(",")}]`;
    }
    const n = Math.floor(rand() * 6);
    return `{${Array.from({ length: n }, () => `${literal(pick(KEYS))}:${value(depth + 1)}`).join(",")}}`;
  };
  return value;
};

const RICH = enc.encode(
  JSON.stringify({
    action: "labeled",
    ref: "refs/heads/main",
    sha: "abc123",
    forced: false,
    created: false,
    deleted: true,
    installation: { id: 7 },
    repository: { id: 42, full_name: "o/r", default_branch: "main" },
    commits: [
      { added: [".mergeloop/mergeloop.yml", "other.txt", "héllo 😀"], removed: [], modified: [] },
      { added: [], removed: [".mergepatrol/mergepatrol.yml"], modified: [] },
    ],
    pull_request: {
      number: 123,
      state: "open",
      updated_at: "2026-12-02T15:49:56Z",
      head: { sha: "deadbeef", repo: { full_name: "fork/r" } },
    },
    label: { name: "mergeloop" },
    changes: { name: { from: "queue" } },
    check_run: { head_sha: "c1" },
    check_suite: { head_sha: "c2", pull_requests: [{ number: 1 }, { number: 2 }, 3] },
    workflow_run: { head_sha: "w1" },
    extra: { nested: [true, false, null, -3.25, 'escaped\n\t"\\'] },
  }),
);

const same = (body: Uint8Array, label: string) => {
  const got = readPayload(body);
  const want = reference(body);
  expect(got === undefined, `${label}: taken?`).toBe(want === undefined);
  if (got !== undefined && want !== undefined) expect(got, label).toEqual(want);
};

describe("readPayload against JSON.parse, seeded", () => {
  it("agreesOnGeneratedDeliveries", () => {
    const rand = random(1337);
    const value = generate(rand);
    for (let i = 0; i < 4000; i++) {
      const v = value(0);
      same(enc.encode(v), `#${i}`);
    }
  });

  it("agreesOnEveryTruncationOfARichDelivery", () => {
    expect(readPayload(RICH)).toEqual(reference(RICH));
    for (let n = 0; n < RICH.length; n++) same(RICH.subarray(0, n), `truncated at ${n}`);
  });

  it("agreesOnByteMutationsOfARichDelivery", () => {
    const rand = random(4242);
    for (let i = 0; i < 3000; i++) {
      const copy = new Uint8Array(RICH);
      const ops = 1 + Math.floor(rand() * 3);
      for (let o = 0; o < ops; o++)
        copy[Math.floor(rand() * copy.length)] = Math.floor(rand() * 256);
      same(copy, `mutation #${i}`);
    }
  });
});
