// What the repo routes decide and write, apart from GitHub and the stores: the skill's lookups and
// plan, an update's plan for the config file, and each PR's title and body. Ports of
// `skill_plan`, `skill_file`, `skill_lookups`, `skill_copy`, `config_update`, `dequeues_first`,
// `settings_list`, `config_pr` and the bodies `propose_rewrite` and `propose_skill` write, of
// `crates/web/src/api.rs`, with the views a repo's settings go in and out by.
// `test/fixtures/proposals/` holds each against the Rust's own code, byte for byte.
import type { ApiViews } from "@mergeloop/api/routes";
import { Provider, RepoConfig, type ReviewSettings, Str } from "@mergeloop/core";
import type { Files } from "@mergeloop/github";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { barOf, barViews } from "./reviewSettings.ts";
import { SKILL } from "./skill.ts";

export { SKILL };

/** `From<Provider> for ProviderView`. */
export const providerView = (p: Provider.Provider): ApiViews.ProviderView => ({
  id: Provider.asStr(p),
  name: Provider.name(p),
  models: Provider.models(p).map((m) => ({ id: m.id, name: m.name })),
});

/** MergeLoop's branch for the PR that changes a repo's config file. */
export const CONFIG_BRANCH = "mergeloop/config";
/** MergeLoop's branch for the PR that updates a repo's skill. */
export const SKILL_BRANCH = "mergeloop/skill";
/** The skill's dir in a skills dir. */
export const SKILL_NAME = "mergeloop";
/** Its dir from before the rename, which an update of the skill moves to `SKILL_NAME`. */
export const LEGACY_SKILL_NAME = "mergepatrol";
/** Where agents look for repo skills: `.agents` for most, `.claude` for Claude Code. */
export const SKILL_DIRS = [".agents/skills", ".claude/skills"] as const;

export const LOSES_COMMENTS =
  "This drops the file's comments: carry them over, then queue this PR.";
export const NOT_QUEUING = "This repo does not queue yet.";

/** Where a repo's copy of the skill is against the one MergeLoop ships. */
export type SkillState = ApiViews.SkillStateView;

/**
 * `skill_plan`: the state of the skill's copies, by path, with the `legacy` copies there are, and
 * the paths an update writes.
 */
export const skillPlan = (
  copies: ReadonlyArray<readonly [string, Option.Option<string>]>,
  legacy: ReadonlyArray<string>,
): readonly [SkillState, Array<string>] => {
  const stale = copies.filter(([, text]) => !Option.contains(text, SKILL)).map(([path]) => path);
  const state: SkillState =
    stale.length === 0 && legacy.length === 0
      ? "current"
      : copies.every(([, text]) => Option.isNone(text)) && legacy.length === 0
        ? "missing"
        : "outdated";
  return [state, stale];
};

/** `skill_file`: the skill's file in skills dir `dir`, under the skill's `name`. */
export const skillFile = (dir: string, name: string): string => `${dir}/${name}/SKILL.md`;

/** How many lookups `skillLookups` makes for each skills dir. */
export const SKILL_LOOKUPS = 6;

/**
 * `skill_lookups`: each step of the path, which must be a dir and not a link, the skill on the
 * default branch, on the update's branch, and the copy under its old name on the default branch.
 */
export const skillLookups = (dir: string): ReadonlyArray<readonly [string, string]> => {
  const top = dir.split("/")[0] ?? dir;
  const file = skillFile(dir, SKILL_NAME);
  return [
    ["HEAD", top],
    ["HEAD", dir],
    ["HEAD", `${dir}/${SKILL_NAME}`],
    ["HEAD", file],
    [`refs/heads/${SKILL_BRANCH}`, file],
    ["HEAD", skillFile(dir, LEGACY_SKILL_NAME)],
  ];
};

/** One skills dir's copy, as `skillCopy` reads it. */
export interface SkillCopy {
  /** On the default branch. */
  readonly text: Option.Option<string>;
  /** On the update's branch. */
  readonly onBranch: Option.Option<string>;
  /** Whether the default branch has the copy under the skill's old name. */
  readonly legacy: boolean;
}

/**
 * `skill_copy`: one skills dir's copy, from its lookups. `None` when a step of its path is a link
 * elsewhere, as `.claude/skills` to `.agents/skills`: a commit cannot write through it, and the
 * link shows the skill there already.
 */
export const skillCopy = (
  objects: ReadonlyArray<Option.Option<Files.GitObject>>,
): Option.Option<SkillCopy> => {
  if (objects.length !== SKILL_LOOKUPS) return Option.none();
  const none = Option.none<Files.GitObject>();
  const [top = none, dir = none, skill = none, file = none, branch = none, legacy = none] = objects;
  if (!skillDirWritable(top, dir, skill, file)) return Option.none();
  const text = (o: Option.Option<Files.GitObject>) =>
    Option.isSome(o) && o.value._tag === "Blob" ? Option.some(o.value.text) : Option.none();
  const blob = (o: Option.Option<Files.GitObject>) => Option.isSome(o) && o.value._tag === "Blob";
  return Option.some({ text: text(file), onBranch: text(branch), legacy: blob(legacy) });
};

/** A tree entry's mode for a dir, and for a file, plain or executable. */
const DIR_MODE = 0o040000;
const FILE_MODES: ReadonlyArray<number> = [0o100644, 0o100755];

/**
 * Whether a commit may write the skill's file through `top`, `top/skills`, its dir and the file:
 * each step absent or a dir, and named a dir by its parent; the file absent or a plain file, and
 * named one by its dir. A link (a blob), a submodule, or anything else at any step is left alone:
 * a commit cannot write through it, or would replace what is there. The setup's skill paths and an
 * update's go by this one rule. Differs on purpose: the Rust's setup refuses only a link at
 * `top/skills`, and `skill_copy` passes a submodule, or a dir where the file is.
 */
export const skillDirWritable = (
  top: Option.Option<Files.GitObject>,
  dir: Option.Option<Files.GitObject>,
  skill: Option.Option<Files.GitObject>,
  file: Option.Option<Files.GitObject>,
): boolean => {
  const dirOrNone = (o: Option.Option<Files.GitObject>) =>
    Option.isNone(o) || o.value._tag === "Tree";
  /** What `parent` says `child` is: its mode, if `parent` is a dir that has it. */
  const modeIn = (parent: Option.Option<Files.GitObject>, child: string) =>
    Option.isSome(parent) && parent.value._tag === "Tree"
      ? parent.value.entries.find(([n]) => n === child)?.[1]
      : undefined;
  const dirIn = (parent: Option.Option<Files.GitObject>, child: string) => {
    const mode = modeIn(parent, child);
    return mode === undefined || mode === DIR_MODE;
  };
  const fileMode = modeIn(skill, "SKILL.md");
  return (
    dirOrNone(top) &&
    dirOrNone(dir) &&
    dirOrNone(skill) &&
    dirIn(top, "skills") &&
    dirIn(dir, SKILL_NAME) &&
    (fileMode === undefined || FILE_MODES.includes(fileMode)) &&
    (Option.isNone(file) || file.value._tag === "Blob")
  );
};

/**
 * `s` as a Markdown code span nothing in it breaks out of: its line breaks spaces, its fence a
 * backtick longer than its longest run of them, and a space inside the fence where it starts or
 * ends with one. A value with neither is `` `s` ``, as the Rust writes it. Differs on purpose: the
 * Rust writes `` `s` `` whatever `s` holds, so a command with a backtick and a line break put
 * mentions, links and `Fixes #1` into a PR the bot opens.
 */
export const code = (s: string): string => {
  const flat = s.replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, " ");
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
};

/** The most a request's settings may hold: what a config file sensibly does. */
export const BOUNDS = {
  /** GitHub's own limit on a label's name. */
  label: 50,
  model: 200,
  verify: 20,
  command: 2000,
  branches: 50,
  /** Git's own limit on a ref's name, near enough. */
  branch: 255,
  paths: 50,
  path: 255,
} as const;

/** A character no label, model or branch holds: a control character, or a line separator. */
const isControl = (x: string): boolean =>
  [...x].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
  });

/**
 * Why the request's settings are past what a config file sensibly holds, if they are: each
 * string and list within `BOUNDS`, and no control character in a label, a model, a branch or a path.
 * Differs on purpose: the Rust's `check` bounds none of them.
 */
export const outOfBounds = (s: RepoConfig.RepoSettings): Option.Option<string> => {
  const models = [
    s.agent.model,
    ...[s.agent.overrides.rebase, s.agent.overrides.fix, s.agent.overrides.review].flatMap((t) =>
      Option.isSome(t) ? [t.value.model] : [],
    ),
  ];
  if (s.label.length > BOUNDS.label)
    return Option.some(`label: at most ${BOUNDS.label} characters`);
  if (models.some((m) => m.length > BOUNDS.model)) {
    return Option.some(`agent.model: at most ${BOUNDS.model} characters`);
  }
  if (s.verify.length > BOUNDS.verify)
    return Option.some(`verify: at most ${BOUNDS.verify} commands`);
  if (s.verify.some((c) => c.length > BOUNDS.command)) {
    return Option.some(`verify: a command of at most ${BOUNDS.command} characters`);
  }
  if (s.branches.length > BOUNDS.branches) {
    return Option.some(`branches: at most ${BOUNDS.branches}`);
  }
  if (s.branches.some((b) => b.length > BOUNDS.branch)) {
    return Option.some(`branches: a name of at most ${BOUNDS.branch} characters`);
  }
  if (s.up_to_date_paths.length > BOUNDS.paths) {
    return Option.some(`up_to_date_paths: at most ${BOUNDS.paths}`);
  }
  if (s.up_to_date_paths.some((p) => p.length > BOUNDS.path)) {
    return Option.some(`up_to_date_paths: a path of at most ${BOUNDS.path} characters`);
  }
  if ([s.label, ...models, ...s.branches, ...s.up_to_date_paths].some(isControl)) {
    return Option.some("label, model, branches and paths hold no control character or line break");
  }
  return Option.none();
};

/** What an update does about a repo's config file: `ConfigUpdate`. */
export type ConfigUpdate =
  /** The default branch has it already. */
  | "current"
  /** Open the PR, or bring the open one up to date. */
  | "propose"
  /** The open PR has it already: only queueing it is left. */
  | "queue"
  /** The open PR changes the settings too: someone's change, not the update's to touch. */
  | "leave"
  /** Rewriting the open PR would lose comments: the update does not push. */
  | "keepComments";

/**
 * `config_update`: `text` is the file on the default branch, which sets `settings`; `open` the
 * file on the open PR's branch, if a PR is open.
 */
export const configUpdate = (
  settings: RepoConfig.RepoSettings,
  text: string,
  open: Option.Option<Option.Option<string>>,
  defaults: RepoConfig.RepoSettings,
): ConfigUpdate => {
  if (RepoConfig.writtenIn(settings, text, defaults)) return "current";
  if (Option.isNone(open)) return "propose";
  const theirs = RepoConfig.fromFile(Option.getOrUndefined(open.value), defaults);
  if (theirs._tag === "Failure" || !sameSettings(theirs.success, settings)) return "leave";
  if (Option.exists(open.value, (t) => RepoConfig.writtenIn(settings, t, defaults))) {
    return "queue";
  }
  if (
    RepoConfig.losesCommentsOf(settings, text, defaults) ||
    Option.exists(open.value, (t) => RepoConfig.losesCommentsOf(settings, t, defaults))
  ) {
    return "keepComments";
  }
  return "propose";
};

/** `RepoSettings`' derived `PartialEq`. */
export const sameSettings: (a: RepoConfig.RepoSettings, b: RepoConfig.RepoSettings) => boolean =
  Schema.toEquivalence(RepoConfig.RepoSettings);

/**
 * `dequeues_first`: whether a rewrite of the open PR must take it out of the queue first. A
 * default branch that does not parse has no labels to read and no queue running.
 */
export const dequeuesFirst = (
  losesComments: boolean,
  base: Option.Option<string>,
  defaults: RepoConfig.RepoSettings,
): boolean =>
  losesComments && RepoConfig.fromFile(Option.getOrUndefined(base), defaults)._tag === "Success";

/** `settings_list`: the settings as a PR's body lists them. */
export const settingsList = (settings: RepoConfig.RepoSettings): string => {
  const verify =
    settings.verify.length === 0
      ? "none: the agent uses the checks this repo's CI runs"
      : settings.verify.map(code).join(", ");
  const allowed = RepoConfig.fixCiAllowed(settings.fix_ci);
  const fixCi =
    allowed === 0 ? "off" : allowed === 1 ? "on, one attempt" : `on, up to ${allowed} attempts`;
  const branches =
    settings.branches.length === 0
      ? "the default branch only"
      : `the default branch, ${settings.branches.map(code).join(", ")}`;
  const paths =
    settings.up_to_date_paths.length === 0
      ? ""
      : `\n- Up-to-date paths: ${settings.up_to_date_paths.map(code).join(", ")}`;
  const r = settings.agent;
  const overrides = (
    [
      ["Rebase conflicts", r.overrides.rebase],
      ["Fixes", r.overrides.fix],
      ["Reviews", r.overrides.review],
    ] as const
  )
    .flatMap(([task, t]) =>
      Option.isSome(t)
        ? [`\n  - ${task}: ${Provider.name(t.value.provider)} ${code(t.value.model)}`]
        : [],
    )
    .join("");
  return `- Trigger label: ${code(settings.label)}\n- Batch size: ${settings.batch_size}\n- Default model: ${Provider.name(r.provider)} ${code(r.model)}, effort ${code(r.effort)}${overrides}\n- Verify commands: ${verify}\n- Fix failed checks: ${fixCi}\n- Queues: ${branches}${paths}`;
};

/** `config_pr`: the title and body of the PR that writes the config file from the dashboard. */
export const configPr = (
  settings: RepoConfig.RepoSettings,
  at: RepoConfig.ConfigPath,
  update: boolean,
  branch: string,
  skills: ReadonlyArray<string>,
): readonly [string, string] => {
  const path = RepoConfig.configPathPath(at);
  const list = settingsList(settings);
  const skillsText =
    skills.length === 0
      ? ""
      : `\n\nIt also adds the MergeLoop agent skill, at ${skills.map(code).join(" and ")}, so coding agents in this repo queue their PRs instead of merging them.`;
  return update
    ? [
        "Update the MergeLoop settings",
        `This PR changes ${code(path)}, as edited in the MergeLoop dashboard. The queue uses the new settings once this PR merges into ${code(branch)}.\n\n${list}`,
      ]
    : [
        "Set up MergeLoop",
        `This PR adds ${code(path)} with the settings below. Once it merges into ${code(branch)}, MergeLoop runs a merge queue on this repo: add the ${code(settings.label)} label to a PR to queue it.\n\n${list}${skillsText}\n\nTo change the settings later, edit the file, or use the MergeLoop dashboard, which opens a PR like this one.`,
      ];
};

/** The title `propose_rewrite` gives its PR. */
export const REWRITE_TITLE = "Update the MergeLoop settings";

/** The body `propose_rewrite` gives its PR: the file MergeLoop's way, keeping the queue's settings. */
export const rewriteBody = (
  settings: RepoConfig.RepoSettings,
  defaults: RepoConfig.RepoSettings,
  at: RepoConfig.ConfigPath,
  text: string,
): string => {
  const comments = RepoConfig.losesCommentsOf(settings, text, defaults)
    ? "\n\nIt replaces the file, so the file's comments are lost: carry them over in this PR if you want to keep them."
    : "";
  return `This PR writes ${code(RepoConfig.configPathPath(at))} the way MergeLoop writes it now: it renames old settings and keeps only those that differ from the workspace, so the rest follow it from now on. The queue runs as it did, with these settings.\n\n${settingsList(settings)}${comments}`;
};

/** The title `propose_skill` gives its PR. */
export const SKILL_TITLE = "Update the MergeLoop skill";

/** The body `propose_skill` gives its PR: the copies it writes, and the old ones it deletes. */
export const skillBody = (
  paths: ReadonlyArray<string>,
  legacy: ReadonlyArray<string>,
  branch: string,
): string => {
  const listed = (ps: ReadonlyArray<string>) => ps.map(code).join(" and ");
  let body = "";
  if (paths.length > 0) {
    body += `This PR writes the current MergeLoop agent skill to ${listed(paths)}, so coding agents in this repo follow how MergeLoop works now: they queue their PRs, then work every review comment to resolved. Once it merges into ${code(branch)}, agents read the new skill.\n\nIt replaces the copy that is there, so a change made to the skill in this repo is lost: carry it over in this PR if you want to keep it.`;
  }
  if (legacy.length > 0) {
    const it = body === "" ? "This PR" : "\n\nIt also";
    body += `${it} deletes ${listed(legacy)}, the skill under its name from before Mergepatrol became MergeLoop, so agents read only the \`mergeloop\` skill.`;
  }
  return body;
};

type SettingsIn = typeof ApiViews.RepoSettingsIn.Type;

const taskModel = (t: ApiViews.TaskModelView | null | undefined) =>
  Option.map(Option.fromNullishOr(t), (m) => ({ provider: m.provider, model: Str.trim(m.model) }));

const kept = (xs: ReadonlyArray<string>) => xs.map(Str.trim).filter((x) => x !== "");

/** `From<RepoSettingsView> for RepoSettings`: the label, models, commands and branches trimmed. */
export const settingsOf = (v: SettingsIn): RepoConfig.RepoSettings => {
  const bars: { [K in ReviewSettings.Kind]?: ReviewSettings.Bar } = {};
  for (const b of v.review?.bars ?? []) bars[b.kind] = barOf(b.bar);
  return {
    label: Str.trim(v.label),
    batch_size: v.batch_size,
    agent: {
      provider: v.provider,
      model: Str.trim(v.model),
      effort: v.effort,
      overrides: {
        rebase: taskModel(v.overrides?.rebase),
        fix: taskModel(v.overrides?.fix),
        review: taskModel(v.overrides?.review),
      },
    },
    verify: kept(v.verify),
    fix_ci: { enabled: v.fix_ci, attempts: v.fix_ci_attempts },
    branches: kept(v.branches),
    up_to_date_paths: kept(v.up_to_date_paths),
    review: {
      enabled: Option.fromNullishOr(v.review?.enabled),
      bars,
      require_resolved: Option.fromNullishOr(v.review?.require_resolved),
      depth: Option.fromNullishOr(v.review?.depth),
    },
  };
};

const taskModelView = (t: Option.Option<RepoConfig.TaskModel>): ApiViews.TaskModelView | null =>
  Option.getOrNull(Option.map(t, (m) => ({ provider: m.provider, model: m.model })));

/** `From<RepoSettings> for RepoSettingsView`. */
export const settingsView = (s: RepoConfig.RepoSettings): ApiViews.RepoSettingsView => ({
  label: s.label,
  batch_size: s.batch_size,
  provider: s.agent.provider,
  model: s.agent.model,
  effort: s.agent.effort,
  overrides: {
    rebase: taskModelView(s.agent.overrides.rebase),
    fix: taskModelView(s.agent.overrides.fix),
    review: taskModelView(s.agent.overrides.review),
  },
  verify: s.verify,
  fix_ci: s.fix_ci.enabled,
  fix_ci_attempts: s.fix_ci.attempts,
  branches: s.branches,
  up_to_date_paths: s.up_to_date_paths,
  review: {
    enabled: Option.getOrNull(s.review.enabled),
    bars: barViews(s.review.bars),
    ...Option.match(s.review.require_resolved, {
      onNone: () => ({}),
      onSome: (require_resolved) => ({ require_resolved }),
    }),
    ...Option.match(s.review.depth, { onNone: () => ({}), onSome: (depth) => ({ depth }) }),
  },
});
