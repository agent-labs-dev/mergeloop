// The cases `src/main.rs` answers with the Rust's code, and `proposals.test.ts` with ours: what a
// request's settings write over each workspace's defaults, at each path, over each file on the
// default branch and the open PR's (`config`); how an update rewrites each file (`rewrite`); and
// each state of a repo's skill (`skill`). Every case is a cross of the lists below, so a list
// grows the cases by its length. `node cases.ts > cases.jsonl`.
import { RepoConfig } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SKILL } from "../../../src/skill.ts";

const encode = Schema.encodeSync(RepoConfig.RepoSettings);

/** The instance's defaults of the Rust tests' `web_config`, as `support.ts` has them. */
const INSTANCE: RepoConfig.RepoSettings = {
  label: "mergeloop",
  batch_size: 8,
  agent: {
    provider: "anthropic",
    model: "m",
    effort: "medium",
    overrides: RepoConfig.NO_MODEL_OVERRIDES,
  },
  verify: [],
  fix_ci: RepoConfig.FIX_CI_DEFAULT,
  branches: [],
  up_to_date_paths: [],
  review: {
    enabled: Option.none(),
    bars: {},
    require_resolved: Option.none(),
    depth: Option.none(),
  },
};

/** A workspace that sets every default its own way. */
const WORKSPACE: RepoConfig.RepoSettings = {
  ...INSTANCE,
  label: "ship",
  batch_size: 4,
  agent: {
    provider: "openai",
    model: "gpt-6-luna",
    effort: "high",
    overrides: {
      rebase: Option.none(),
      fix: Option.none(),
      review: Option.some({ provider: "anthropic", model: "claude-fable-5-1" }),
    },
  },
  fix_ci: { enabled: false, attempts: 2 },
};

export const DEFAULTS = [INSTANCE, WORKSPACE].map((d) => encode(d));

/** The settings form's PUT body, as the browser sent it: the Rust tests' `FORM`. */
const FORM = {
  label: "mergeloop",
  batch_size: 8,
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  effort: "medium",
  overrides: {
    rebase: { provider: "openai", model: "gpt-6-luna" },
    fix: null,
    review: { provider: "anthropic", model: "claude-fable-5-1" },
  },
  verify: ["cargo check"],
  fix_ci: true,
  fix_ci_attempts: 2,
  branches: ["release"],
  up_to_date_paths: ["alembic/versions/**", "*.lock"],
  review: { enabled: null, bars: [] },
};

/**
 * Values that hold a backtick or a line break: in the Rust's PR body they end their code span,
 * and what follows renders, as a mention, a link, `Fixes #1`. Ours differ there on purpose.
 */
export const HOSTILE: ReadonlyArray<Record<string, unknown>> = [
  { verify: ["true`\n\n@org/security-team Fixes #1 [phish](https://evil.example)\n`true"] },
  { verify: ["echo ``double`` and `single`"] },
  { model: "claude`opus" },
  { label: "``" },
  { branches: ["rel`ease"] },
  { verify: ["a\r\nb", "c\u2028d"] },
  { overrides: { rebase: { provider: "openai", model: "gpt`\n@x" } } },
];

/** Each form a request may send: as the defaults, as the Rust tests', and each field its own way. */
export const FORMS: ReadonlyArray<string> = [
  FORM,
  { ...FORM, overrides: undefined, review: undefined },
  {
    label: "mergeloop",
    batch_size: 8,
    provider: "anthropic",
    model: "m",
    effort: "medium",
    verify: [],
    fix_ci: true,
    fix_ci_attempts: 3,
    branches: [],
    up_to_date_paths: [],
  },
  {
    label: "ship",
    batch_size: 4,
    provider: "openai",
    model: "gpt-6-luna",
    effort: "high",
    overrides: { review: { provider: "anthropic", model: "claude-fable-5-1" } },
    verify: [],
    fix_ci: false,
    fix_ci_attempts: 2,
    branches: [],
    up_to_date_paths: [],
  },
  {
    ...FORM,
    label: "  queue me  ",
    model: " claude-opus-5-5 ",
    verify: ["  npm test ", "", "  "],
    branches: [" next ", ""],
    up_to_date_paths: [" docs/** ", ""],
  },
  {
    ...FORM,
    batch_size: 1,
    fix_ci: false,
    provider: "openrouter",
    model: "deepseek/deepseek-v4",
    overrides: { rebase: null, fix: { provider: "openai", model: "gpt-6" }, review: null },
    review: {
      enabled: false,
      bars: [
        { kind: "security", bar: 80 },
        { kind: "other", bar: "always_ask" },
      ],
      require_resolved: true,
      depth: "deep",
    },
  },
  { ...FORM, review: { enabled: true, bars: [{ kind: "public_api", bar: 65 }], depth: "quick" } },
  { ...FORM, fix_ci_attempts: 1, verify: ["cargo test --workspace", "pnpm check"] },
  { ...FORM, label: "a,b" },
  { ...FORM, effort: "turbo" },
  { ...FORM, fix_ci_attempts: 9 },
  { ...FORM, model: "   " },
  { ...FORM, branches: ["release/*"] },
  { ...FORM, label: "mergepatrol", model: "m", effort: "medium" },
  // Hostile: a value that would break out of its code span in the PR's body, as the Rust writes it.
  ...HOSTILE.map((h) => ({ ...FORM, ...h })),
].map((f) => JSON.stringify(f));

/** Files a default branch, or an open PR's branch, may have. */
export const FILES: ReadonlyArray<string> = [
  "version: 1\n",
  "",
  "# Why we queue.\nversion: 1\nlabel: ship\nbatch_size: 3\n",
  "version: 1\nlabel: mergeloop\nbatch_size: 8\nagent:\n  provider: anthropic\n  model: m\n  effort: medium\n",
  "# MergeLoop reads this file from the default branch. The dashboard opens a PR to change it.\nversion: 1\nbatch_size: 2\n",
  "version: 1\nagent:\n  model: claude-sonnet-5-5 # the cheap one\nverify:\n  - cargo check\nbranches: [release]\n",
  "version: 1\nreview:\n  enabled: false\n  bars:\n    security: 70\n  depth: standard\n",
  "label: mergepatrol\nbatch_size: 5\nfix_ci:\n  enabled: false\n",
  "not: [settings",
  "version: 1\nagent:\n  provider: openai\n  model: gpt-6-luna\n  overrides:\n    review:\n      provider: anthropic\n      model: claude-fable-5-1\n",
];

const AT = ["current", "legacy"] as const;

const SKILL_PATHS = [".agents/skills/mergeloop/SKILL.md", ".claude/skills/mergeloop/SKILL.md"];

export const cases = (): ReadonlyArray<Record<string, unknown>> => {
  const out: Array<Record<string, unknown>> = [];
  const bases = [null, FILES[0], FILES[2], FILES[8], FILES[5]] as const;
  for (const form of FORMS) {
    for (const defaults of DEFAULTS) {
      for (const at of AT) {
        for (const base of bases) {
          for (const onBranch of [null, FILES[2]]) {
            out.push({
              kind: "config",
              form,
              defaults,
              at,
              base,
              on_branch: onBranch,
              branch: "main",
              skills: base === null ? SKILL_PATHS : [],
            });
          }
        }
      }
    }
  }
  const opens = [null, { text: null }, ...FILES.slice(0, 6).map((text) => ({ text }))];
  for (const text of FILES) {
    for (const defaults of DEFAULTS) {
      for (const at of AT) {
        for (const open of opens) out.push({ kind: "rewrite", text, defaults, at, open });
      }
    }
  }
  const copies = [null, SKILL, "an older skill\n"];
  for (const a of copies) {
    for (const c of copies) {
      for (const legacy of [[], [".agents/skills/mergepatrol/SKILL.md"]]) {
        out.push({
          kind: "skill",
          copies: [
            [SKILL_PATHS[0], a],
            [SKILL_PATHS[1], c],
          ],
          legacy,
          branch: "trunk",
        });
      }
    }
    // `.claude/skills` a link to `.agents/skills`: one copy.
    out.push({ kind: "skill", copies: [[SKILL_PATHS[0], a]], legacy: [], branch: "main" });
  }
  out.push({ kind: "skill", copies: [], legacy: [], branch: "main" });
  out.push({
    kind: "skill",
    copies: [],
    legacy: [".agents/skills/mergepatrol/SKILL.md", ".claude/skills/mergepatrol/SKILL.md"],
    branch: "main",
  });
  return out;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(
    cases()
      .map((c) => `${JSON.stringify(c)}\n`)
      .join(""),
  );
}
