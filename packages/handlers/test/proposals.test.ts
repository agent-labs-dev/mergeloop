// What the repo routes write into a PR, against what the Rust's own code writes, case by case,
// byte for byte: `fixtures/proposals/` runs `to_yaml`, `config_pr`, `propose_rewrite`,
// `propose_skill`, `config_update`, `dequeues_first` and `skill_plan` of `crates/web/src` over
// `cases.ts`, and pins what it ran on. Every case is compared, and every field of it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "@effect/vitest";
import { ApiViews } from "@mergeloop/api/routes";
import { RepoConfig } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import {
  CONFIG_BRANCH,
  code,
  configPr,
  configUpdate,
  dequeuesFirst,
  REWRITE_TITLE,
  rewriteBody,
  SKILL,
  SKILL_BRANCH,
  SKILL_DIRS,
  SKILL_TITLE,
  settingsList,
  settingsOf,
  skillBody,
  skillLookups,
  skillPlan,
} from "../src/repoPlan.ts";
import { cases } from "./fixtures/proposals/cases.ts";
import { web } from "./fixtures/proposals/extract.ts";
import { digest } from "./fixtures/proposals/inputs.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (f: string) => readFileSync(`${ROOT}${f}`, "utf8");
const HERE = "packages/handlers/test/fixtures/proposals/";

// biome-ignore lint/suspicious/noExplicitAny: a case and the Rust's answer, read field by field.
type Json = any;

const expected = (): ReadonlyArray<Json> =>
  read(`${HERE}expected.jsonl`)
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Json);

const decodeForm = Schema.decodeUnknownSync(ApiViews.RepoSettingsIn);
const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);
const encodeSettings = Schema.encodeSync(RepoConfig.RepoSettings);
const text = (t: string | null | undefined) => Option.fromNullishOr(t);

/** What ours makes of a case, in the shape the Rust program writes. */
const ours = (c: Json): Json => {
  switch (c.kind) {
    case "lookups":
      return SKILL_DIRS.map((d) => skillLookups(d).map(([r, p]) => [r, p]));
    case "config": {
      const settings = settingsOf(decodeForm(JSON.parse(c.form)));
      const at = c.at as RepoConfig.ConfigPath;
      const defaults = RepoConfig.configPathInherit(at, decodeSettings(c.defaults));
      const base = text(c.base);
      const content = RepoConfig.toYaml(settings, defaults);
      const losesComments = [base, text(c.on_branch)].some((t) =>
        Option.exists(t, (f) => RepoConfig.losesCommentsOf(settings, f, defaults)),
      );
      const [title, body] = configPr(settings, at, Option.isSome(base), c.branch, c.skills);
      return {
        check: Option.getOrNull(RepoConfig.check(settings)),
        settings: encodeSettings(settings),
        content,
        same: Option.contains(base, content),
        loses_comments: losesComments,
        dequeues_first: dequeuesFirst(losesComments, base, defaults),
        title,
        body,
        list: settingsList(settings),
      };
    }
    case "rewrite": {
      const at = c.at as RepoConfig.ConfigPath;
      const defaults = RepoConfig.configPathInherit(at, decodeSettings(c.defaults));
      const read = RepoConfig.fromFileAt(at, c.text, defaults);
      if (read._tag === "Failure") return { error: read.failure };
      const settings = read.success;
      const open =
        c.open === null ? Option.none<Option.Option<string>>() : Option.some(text(c.open.text));
      return {
        update: configUpdate(settings, c.text, open, defaults),
        loses_comments: RepoConfig.losesCommentsOf(settings, c.text, defaults),
        proposal: {
          base: "main",
          files: [[RepoConfig.configPathPath(at), RepoConfig.toYaml(settings, defaults)]],
          removed: [],
          branch: CONFIG_BRANCH,
          title: REWRITE_TITLE,
          body: rewriteBody(settings, defaults, at, c.text),
        },
      };
    }
    case "skill": {
      const copies = (c.copies as Array<[string, string | null]>).map(
        ([p, t]) => [p, text(t)] as const,
      );
      const [state, paths] = skillPlan(copies, c.legacy);
      return {
        state,
        paths,
        proposal:
          state === "current"
            ? null
            : {
                base: c.branch,
                files: paths.map((p) => [p, SKILL]),
                removed: c.legacy,
                branch: SKILL_BRANCH,
                title: SKILL_TITLE,
                body: skillBody(paths, c.legacy, c.branch),
              },
      };
    }
  }
  throw new Error(`no kind ${c.kind}`);
};

describe("what a repo's PRs carry, against the Rust's own code", () => {
  it("is the Rust's, byte for byte, in every case", () => {
    const all = expected();
    // The lookups, then every case `cases.ts` makes.
    expect(all.length).toBe(cases().length + 1);
    const differ: Array<string> = [];
    for (const [k, c] of all.entries()) {
      const mine = ours(c);
      // A value that breaks a code span: the body is the Rust's but for that span, on purpose.
      if (c.kind === "config" && c.rust.body !== undefined) {
        c.rust.body = spans(c.rust.body, c.rust.settings);
        c.rust.list = spans(c.rust.list, c.rust.settings);
      }
      if (JSON.stringify(sorted(mine)) !== JSON.stringify(sorted(c.rust))) {
        differ.push(`case ${k} (${c.kind}): ${JSON.stringify(c).slice(0, 200)}`);
      }
    }
    expect(differ).toEqual([]);
  });

  it("covers each kind, each proposal, and the refusals", () => {
    const all = expected();
    const kinds = (k: string) => all.filter((c) => c.kind === k);
    expect(kinds("config").length).toBeGreaterThan(200);
    expect(kinds("rewrite").length).toBeGreaterThan(200);
    expect(kinds("skill").length).toBeGreaterThan(20);
    // Some refused by `check`, some files that do not parse, every update and skill state.
    expect(kinds("config").some((c) => c.rust.check !== null)).toBe(true);
    expect(kinds("config").some((c) => c.rust.dequeues_first)).toBe(true);
    // Hostile values reach the body, and ours differs from the Rust's there.
    const hostile = kinds("config").filter((c) =>
      valuesOf(c.rust.settings).some((v) => /[`\n]/.test(v)),
    );
    expect(hostile.length).toBeGreaterThan(0);
    const differs = hostile.filter((c) => spans(c.rust.body, c.rust.settings) !== c.rust.body);
    expect(differs.length).toBe(hostile.length);
    expect(kinds("rewrite").some((c) => c.rust.error !== undefined)).toBe(true);
    expect(new Set(kinds("rewrite").map((c) => c.rust.update))).toEqual(
      new Set(["current", "propose", "queue", "leave", "keepComments", undefined]),
    );
    expect(new Set(kinds("skill").map((c) => c.rust.state))).toEqual(
      new Set(["current", "outdated", "missing"]),
    );
  });
});

/** Every string a request sets that its PR body puts in a code span. */
const valuesOf = (settings: Json): Array<string> => [
  settings.label,
  settings.agent.model,
  ...["rebase", "fix", "review"].flatMap((t) => settings.agent.overrides?.[t]?.model ?? []),
  ...(settings.verify ?? []),
  ...(settings.branches ?? []),
];

/** The Rust's `text`, each of the values' `` `v` `` that breaks out written as `code(v)` is. */
const spans = (text: string, settings: Json): string =>
  valuesOf(settings)
    .filter((v) => /[`\r\n\u0085\u2028\u2029]/.test(v))
    .reduce((t, v) => t.split(`\`${v}\``).join(code(v)), text);

/** Keys in order, so two objects that hold the same compare equal as text. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : typeof v === "object" && v !== null
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([, x]) => x !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, x]) => [k, sorted(x)]),
        )
      : v;

describe("the Rust program", () => {
  it("copies the Rust's code as it is now", () => {
    // Else run `fixtures/proposals/regenerate.sh`.
    expect(web()).toBe(read(`${HERE}src/web.rs`));
  });

  it("ran on every input it says it ran on", () => {
    expect(digest()).toBe(read(`${HERE}inputs.sha256`));
  });

  it("runs on the workspace's serde", () => {
    const versions = (lock: string) =>
      new Map(
        [...lock.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].map((m) => [m[1], m[2]]),
      );
    const fixture = versions(read(`${HERE}Cargo.lock`));
    const workspace = versions(read("Cargo.lock"));
    expect(fixture.get("serde")).toBe(workspace.get("serde"));
    for (const [name, version] of fixture) {
      if (workspace.has(name)) expect(version, name).toBe(workspace.get(name));
    }
  });
});

describe("crates/web/src/api.rs", () => {
  // The skill every repo gets is this repo's own, in each copy, and ours is the Rust's.
  it("this_repo_has_the_skill_every_repo_gets", () => {
    expect(SKILL).toBe(read("crates/web/src/skill.md"));
    expect(read(".agents/skills/mergeloop/SKILL.md")).toBe(SKILL);
    expect(read(".claude/skills/mergeloop/SKILL.md")).toBe(SKILL);
  });
});
