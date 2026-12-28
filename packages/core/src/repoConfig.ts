// `.mergeloop/mergeloop.yml`: a repo's queue settings, committed on its default branch so a PR
// cannot change them for itself. A setting the file leaves out follows the workspace, so an empty
// file is a repo that inherits everything. Ported from `crates/core/src/repo_config.rs`.
//
// Customers' repos hold these files, and the dashboard writes them, so the YAML is read and
// written as `serde_yaml` 0.9 does: the `yaml` package only parses the text into nodes, and the
// typing of each scalar, every deserialization error and the writing below follow serde_yaml and
// libyaml's emitter. Where libyaml reads the text otherwise than the `yaml` package (line breaks,
// control chars, tabs, anchor names, comments, under-indented continuation lines, directives,
// where a document ends), `libyamlBreaks`, `libyamlSpacing`, `indentContinuations` and
// `libyamlScanError` bring it back in line, and serde_yaml's errors come in its order: what parsed
// before a syntax error is read first. A syntax error's own wording is mostly the `yaml`
// package's. The JSON forms (`RepoSettings`, `WorkspaceDefaults`) are serde's.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import {
  CST,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  Lexer,
  parseAllDocuments,
  type Document as YamlDocument,
  type Node as YamlNode,
} from "yaml";
import * as ProviderMod from "./provider.ts";
import {
  BAR_ALWAYS,
  BAR_MIN,
  type Bar,
  type Bars,
  barFrom,
  DEPTH_ALL,
  type Depth,
  KIND_ALL,
  type Kind,
  NO_OVERRIDES,
  ReviewOverrides,
  isEmpty as reviewIsEmpty,
} from "./reviewSettings.ts";
import { U32, U64 } from "./serde.ts";
import type { SpendTask } from "./spend.ts";
import { debugStr, lines, trim } from "./str.ts";

const Provider = ProviderMod.Provider;
type Provider = ProviderMod.Provider;

export const REPO_CONFIG_PATH = ".mergeloop/mergeloop.yml";
/** The trigger label a repo has unless its file or its workspace names another. */
export const DEFAULT_LABEL = "mergeloop";

/**
 * Where a repo's config file is. Repos set up before MergeLoop was renamed from Mergepatrol keep
 * theirs at the old path, which MergeLoop reads while the new one is missing, and keep the old
 * default label with it, so their labeled PRs stay queued.
 */
export const ConfigPath = Schema.Literals(["current", "legacy"]);
export type ConfigPath = typeof ConfigPath.Type;

/** In the order MergeLoop looks: the first that is there is the repo's. */
export const CONFIG_PATH_ALL: ReadonlyArray<ConfigPath> = ConfigPath.literals;

export const configPathPath = (at: ConfigPath): string => {
  switch (at) {
    case "current":
      return REPO_CONFIG_PATH;
    case "legacy":
      return ".mergepatrol/mergepatrol.yml";
  }
};

/** The path this is, of `configPathPath`'s. */
export const configPathOf = (path: string): Option.Option<ConfigPath> =>
  Option.fromNullishOr(CONFIG_PATH_ALL.find((at) => configPathPath(at) === path));

/** What a file here inherits from `defaults`. */
export const configPathInherit = (at: ConfigPath, defaults: RepoSettings): RepoSettings =>
  at === "legacy" && defaults.label === DEFAULT_LABEL
    ? { ...defaults, label: "mergepatrol" }
    : defaults;

/** A repo's config file as read from its default branch: where it is, and its text, `None` for none. */
export interface ConfigText {
  readonly at: ConfigPath;
  readonly text: Option.Option<string>;
}

/** No file, so the repo would get one at the current path. */
export const configTextNone = (): ConfigText => ({ at: "current", text: Option.none() });

/** The repo's settings, as `fromFileAt` reads them. */
export const configTextSettings = (
  config: ConfigText,
  defaults: RepoSettings,
): Result.Result<RepoSettings, string> =>
  fromFileAt(config.at, Option.getOrUndefined(config.text), defaults);

/** The agent's `--effort` values. */
export const EFFORTS: ReadonlyArray<string> = ["low", "medium", "high", "xhigh", "max"];

export const TaskModel = Schema.Struct({ provider: Provider, model: Schema.String });
export type TaskModel = typeof TaskModel.Type;

const taskOverride = Schema.OptionFromOptionalNullOr(TaskModel, { onNoneEncoding: "omit" });

/** A model for each task the agent runs, over the default. A task without one runs the default. */
const ModelOverridesFields = Schema.Struct({
  /** Resolving a rebase's conflicts. */
  rebase: taskOverride,
  /** Fixing failed checks. */
  fix: taskOverride,
  /** Reviewing a PR, and answering questions about the review. */
  review: taskOverride,
});
export type ModelOverrides = typeof ModelOverridesFields.Type;

/** Rust's `Default`: no task overrides the default. */
export const NO_MODEL_OVERRIDES: ModelOverrides = {
  rebase: Option.none(),
  fix: Option.none(),
  review: Option.none(),
};

const taskModelEquals = (a: Option.Option<TaskModel>, b: Option.Option<TaskModel>): boolean =>
  Option.isNone(a)
    ? Option.isNone(b)
    : Option.isSome(b) && a.value.provider === b.value.provider && a.value.model === b.value.model;

export const modelOverridesIsEmpty = (o: ModelOverrides): boolean =>
  Option.isNone(o.rebase) && Option.isNone(o.fix) && Option.isNone(o.review);

export const modelOverridesGet = (o: ModelOverrides, task: SpendTask): Option.Option<TaskModel> => {
  switch (task) {
    case "rebase":
      return o.rebase;
    case "fix":
      return o.fix;
    case "review":
      return o.review;
  }
};

const overridesAll = (
  o: ModelOverrides,
): ReadonlyArray<readonly [string, Option.Option<TaskModel>]> => [
  ["rebase", o.rebase],
  ["fix", o.fix],
  ["review", o.review],
];

/** `#[serde(default, skip_serializing_if = "ModelOverrides::is_empty")]`. */
const overridesField = Schema.optionalKey(ModelOverridesFields).pipe(
  Schema.decodeTo(Schema.toType(ModelOverridesFields), {
    decode: SchemaGetter.transformOptional((o: Option.Option<ModelOverrides>) =>
      Option.some(Option.getOrElse(o, () => NO_MODEL_OVERRIDES)),
    ),
    encode: SchemaGetter.transformOptional((o: Option.Option<ModelOverrides>) =>
      Option.filter(o, (overrides) => !modelOverridesIsEmpty(overrides)),
    ),
  }),
);

export const AgentSettings = Schema.Struct({
  /** Whose model the agent runs, with the workspace's key for it. */
  provider: Provider.pipe(Schema.withDecodingDefaultKey(Effect.succeed(ProviderMod.DEFAULT))),
  model: Schema.String,
  effort: Schema.String,
  /** A model for one task over the default: each task without one runs the default. */
  overrides: overridesField,
});
export type AgentSettings = typeof AgentSettings.Type;

/** The provider and model that run `task`: its own, else the default. */
export const agentModel = (agent: AgentSettings, task: SpendTask): readonly [Provider, string] => {
  const own = modelOverridesGet(agent.overrides, task);
  return Option.isSome(own) ? [own.value.provider, own.value.model] : [agent.provider, agent.model];
};

/**
 * When a PR's required checks fail, the agent commits a fix and the checks run again, up to
 * `attempts` times (a `u32`), before the PR is ejected.
 */
export const FixCiSettings = Schema.Struct({ enabled: Schema.Boolean, attempts: U32 });
export type FixCiSettings = typeof FixCiSettings.Type;

/** Rust's `Default`: on, with three fixes of a PR's checks. Most need one, and the rest cover a first that went halfway. */
export const FIX_CI_DEFAULT: FixCiSettings = { enabled: true, attempts: 3 };

/** The most fix attempts that "within reason" allows. */
export const FIX_CI_MAX_ATTEMPTS = 5;

/** How many fixes a PR gets: none when off. */
export const fixCiAllowed = (fixCi: FixCiSettings): number => (fixCi.enabled ? fixCi.attempts : 0);

/** `#[serde(default, skip_serializing_if = "Vec::is_empty")]` on `branches` and `up_to_date_paths`. */
const listField = Schema.optionalKey(Schema.Array(Schema.String)).pipe(
  Schema.decodeTo(Schema.Array(Schema.String), {
    decode: SchemaGetter.transformOptional((o: Option.Option<ReadonlyArray<string>>) =>
      Option.some(Option.getOrElse(o, (): ReadonlyArray<string> => [])),
    ),
    encode: SchemaGetter.transformOptional((o: Option.Option<ReadonlyArray<string>>) =>
      Option.filter(o, (list) => list.length > 0),
    ),
  }),
);

/** `#[serde(default, skip_serializing_if = "ReviewOverrides::is_empty")]` on `review`. */
const reviewField = Schema.optionalKey(ReviewOverrides).pipe(
  Schema.decodeTo(Schema.toType(ReviewOverrides), {
    decode: SchemaGetter.transformOptional((o: Option.Option<ReviewOverrides>) =>
      Option.some(Option.getOrElse(o, () => NO_OVERRIDES)),
    ),
    encode: SchemaGetter.transformOptional((o: Option.Option<ReviewOverrides>) =>
      Option.filter(o, (review) => !reviewIsEmpty(review)),
    ),
  }),
);

/**
 * A repo's settings, complete: the file over the workspace's defaults. `batch_size` is Rust's
 * `usize`, here a non-negative safe integer.
 */
export const RepoSettings = Schema.Struct({
  /** The trigger label. `<label>:priority` jumps the queue, and ejected PRs get `<label>:failed`. */
  label: Schema.String,
  /** The most PRs tested together. 1 tests and merges one PR at a time. */
  batch_size: U64,
  agent: AgentSettings,
  /** Run after an agent resolution or fix, before the publish. */
  verify: Schema.Array(Schema.String),
  fix_ci: FixCiSettings,
  /**
   * The branches with a queue besides the default branch, which always has one. A PR into any
   * other branch is held.
   */
  branches: listField,
  /**
   * Paths, as CODEOWNERS patterns, whose PRs never merge behind their branch: one that changes a
   * matching file is rebased and its checks run again.
   */
  up_to_date_paths: listField,
  /** The agent's review, over the workspace's settings. */
  review: reviewField,
});
export type RepoSettings = typeof RepoSettings.Type;

export interface Labels {
  readonly trigger: string;
  readonly priority: string;
  readonly failed: string;
}

/** A label as MergeLoop creates it on a repo that lacks it. */
export interface LabelSpec {
  readonly name: string;
  readonly color: string;
  readonly description: string;
}

export const labelSpecs = (labels: Labels): readonly [LabelSpec, LabelSpec, LabelSpec] => [
  {
    name: labels.trigger,
    color: "0e8a16",
    description: "Queue this PR: MergeLoop rebases, tests and merges it",
  },
  { name: labels.priority, color: "d93f0b", description: "Jump the MergeLoop queue" },
  {
    name: labels.failed,
    color: "b60205",
    description: "MergeLoop ejected this PR; see its comment",
  },
];

/**
 * What a workspace sets for every repo that leaves it out of its config file. A repo's `verify`,
 * `branches` and `up_to_date_paths` name its own commands, branches and files, so they have no
 * workspace value.
 */
export const WorkspaceDefaults = Schema.Struct({
  label: Schema.String,
  batch_size: U64,
  agent: AgentSettings,
  fix_ci: FixCiSettings,
});
export type WorkspaceDefaults = typeof WorkspaceDefaults.Type;

/** The settings a repo inherits: these over the instance's. */
export const workspaceOver = (
  workspace: WorkspaceDefaults,
  instance: RepoSettings,
): RepoSettings => ({
  ...instance,
  label: workspace.label,
  batch_size: workspace.batch_size,
  agent: workspace.agent,
  fix_ci: workspace.fix_ci,
});

/** Rust's `From<RepoSettings> for WorkspaceDefaults`. */
export const workspaceFromSettings = (s: RepoSettings): WorkspaceDefaults => ({
  label: s.label,
  batch_size: s.batch_size,
  agent: s.agent,
  fix_ci: s.fix_ci,
});

/** How the header `toYaml` writes ends, under every name MergeLoop has gone by. */
const HEADER_END = "The dashboard opens a PR to change it.";

/** The settings of a repo whose default branch has `file`, or the defaults without one. An empty file is the defaults too. */
export const fromFile = (
  file: string | undefined,
  defaults: RepoSettings,
): Result.Result<RepoSettings, string> => fromFileAt("current", file, defaults);

/** The settings of a repo whose file at `at` is `file`, over what a file there inherits. */
export const fromFileAt = (
  at: ConfigPath,
  file: string | undefined,
  defaults0: RepoSettings,
): Result.Result<RepoSettings, string> => {
  const path = configPathPath(at);
  const defaults = configPathInherit(at, defaults0);
  if (file === undefined) return Result.succeed(defaults);
  let parsed: RepoConfig | undefined;
  try {
    parsed = readRepoConfig(file);
  } catch (e) {
    if (e instanceof YamlError) return Result.fail(`${path}: ${e.display()}`);
    throw e;
  }
  const config = parsed ?? EMPTY_CONFIG;
  if (config.version !== undefined && config.version !== 1) {
    return Result.fail(`${path}: version ${config.version} is not supported`);
  }
  // The default model is the default provider's: another provider needs its own.
  const provider = config.agent.provider ?? defaults.agent.provider;
  if (provider !== defaults.agent.provider && config.agent.model === undefined) {
    return Result.fail(`${path}: agent.model: set the ${ProviderMod.name(provider)} model to use`);
  }
  const model = config.agent.model ?? defaults.agent.model;
  // A task the file leaves out follows the workspace. One it names is its own, and may say the
  // repo's default.
  const inherited = defaults.agent.overrides;
  const resolved: Array<Option.Option<TaskModel>> = [];
  for (const [name, own, inheritedTask] of [
    ["rebase", config.agent.overrides.rebase, inherited.rebase],
    ["fix", config.agent.overrides.fix, inherited.fix],
    ["review", config.agent.overrides.review, inherited.review],
  ] as const) {
    if (own === undefined) {
      resolved.push(inheritedTask);
      continue;
    }
    const task = resolveTask(own, name, provider);
    if (Result.isFailure(task)) return Result.fail(`${path}: ${task.failure}`);
    resolved.push(task.success);
  }
  const [rebase = Option.none(), fix = Option.none(), review = Option.none()] = resolved;
  const settings: RepoSettings = {
    label: config.label ?? defaults.label,
    batch_size: config.batch_size ?? defaults.batch_size,
    agent: {
      provider,
      model,
      effort: config.agent.effort ?? defaults.agent.effort,
      overrides: { rebase, fix, review },
    },
    verify: config.verify ?? defaults.verify,
    fix_ci: {
      enabled: config.fix_ci.enabled ?? defaults.fix_ci.enabled,
      attempts: config.fix_ci.attempts ?? defaults.fix_ci.attempts,
    },
    branches: config.branches ?? defaults.branches,
    up_to_date_paths: config.up_to_date_paths ?? defaults.up_to_date_paths,
    review: config.review ?? defaults.review,
  };
  const problem = check(settings);
  return Option.isSome(problem)
    ? Result.fail(`${path}: ${problem.value}`)
    : Result.succeed(settings);
};

/**
 * The task's own model, if it differs from the default. The default model is its provider's:
 * another provider needs its own.
 */
const resolveTask = (
  t: TaskModelConfig,
  task: string,
  provider: Provider,
): Result.Result<Option.Option<TaskModel>, string> => {
  const taskProvider = t.provider ?? provider;
  if (t.model !== undefined)
    return Result.succeed(Option.some({ provider: taskProvider, model: t.model }));
  if (taskProvider === provider) return Result.succeed(Option.none());
  return Result.fail(
    `agent.overrides.${task}.model: set the ${ProviderMod.name(taskProvider)} model to use`,
  );
};

/**
 * The names the queue keeps its retry marks under, beside the trigger's pins: `retry-checks:` in
 * any case, as GitHub's label names are. The one rule for it: the config refuses such a trigger,
 * a delivery of such a label records nothing, and the read never sweeps such a row as a pin.
 */
export const RETRY_MARK_PREFIX = "retry-checks:";
export const isRetryMark = (label: string): boolean =>
  label.slice(0, RETRY_MARK_PREFIX.length).toLowerCase() === RETRY_MARK_PREFIX;

/** Why these settings cannot run a queue, if they cannot. */
export const check = (s: RepoSettings): Option.Option<string> => {
  const label = trim(s.label);
  if (label === "" || label !== s.label || label.includes(",")) {
    return Option.some("label must be a GitHub label: not empty, no commas, no outer spaces");
  }
  if (isRetryMark(label)) {
    return Option.some("label must not start with retry-checks:, which MergeLoop keeps for itself");
  }
  if (s.batch_size === 0) return Option.some("batch_size: 0 merges nothing; 1 is one PR at a time");
  if (!ProviderMod.SUPPORTED.includes(s.agent.provider)) {
    return Option.some(
      `agent.provider: ${ProviderMod.asStr(s.agent.provider)} is not supported yet`,
    );
  }
  if (trim(s.agent.model) === "") return Option.some("agent.model is empty");
  for (const [task, t] of overridesAll(s.agent.overrides)) {
    if (Option.isNone(t)) continue;
    if (!ProviderMod.SUPPORTED.includes(t.value.provider)) {
      return Option.some(
        `agent.overrides.${task}.provider: ${ProviderMod.asStr(t.value.provider)} is not supported yet`,
      );
    }
    if (trim(t.value.model) === "") return Option.some(`agent.overrides.${task}.model is empty`);
  }
  if (!EFFORTS.includes(s.agent.effort)) {
    return Option.some(
      `agent.effort: ${debugStr(s.agent.effort)} is not one of ${EFFORTS.join(", ")}`,
    );
  }
  if (s.verify.some((c) => trim(c) === "")) return Option.some("verify: a command is empty");
  if (s.fix_ci.attempts < 1 || s.fix_ci.attempts > FIX_CI_MAX_ATTEMPTS) {
    return Option.some(
      `fix_ci.attempts: ${s.fix_ci.attempts} is not between 1 and ${FIX_CI_MAX_ATTEMPTS}; turn it off with enabled: false`,
    );
  }
  // Exact names: a pattern would read as one, and queue nothing.
  const bad = s.branches.find(
    (b) => b === "" || trim(b) !== b || ["*", "?", "[", " "].some((c) => b.includes(c)),
  );
  if (bad !== undefined) return Option.some(`branches: ${debugStr(bad)} is not a branch name`);
  // Outer spaces, a bare `/` and a `!` negation would match nothing, without a word.
  const badPath = s.up_to_date_paths.find(
    (p) => trim(p) !== p || /^\/*$/.test(p) || p.startsWith("!"),
  );
  if (badPath !== undefined) {
    return Option.some(`up_to_date_paths: ${debugStr(badPath)} is not a path pattern`);
  }
  return Option.none();
};

/** Whether a PR into `branch` has a queue: the default branch, or a listed one. */
export const queues = (s: RepoSettings, branch: string, defaultBranch: string): boolean =>
  branch === defaultBranch || s.branches.includes(branch);

export const labels = (s: RepoSettings): Labels => ({
  trigger: s.label,
  priority: `${s.label}:priority`,
  failed: `${s.label}:failed`,
});

const arraysEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The file that reads back as these settings over `defaults`, and sets nothing else. */
export const toYaml = (s: RepoSettings, defaults: RepoSettings): string => {
  const a = s.agent;
  const d = defaults.agent;
  // A model belongs to its provider, so the two are written together: the workspace's provider
  // can change under a model the file names.
  const model = a.provider !== d.provider || a.model !== d.model;
  const entries: Array<readonly [string, Out]> = [["version", plain("1")]];
  if (s.label !== defaults.label) entries.push(["label", str(s.label)]);
  if (s.batch_size !== defaults.batch_size)
    entries.push(["batch_size", plain(String(s.batch_size))]);
  const agent: Array<readonly [string, Out]> = [];
  if (model) agent.push(["provider", str(a.provider)], ["model", str(a.model)]);
  if (a.effort !== d.effort) agent.push(["effort", str(a.effort)]);
  const overrides: Array<readonly [string, Out]> = [];
  for (const [name, own, inherited] of [
    ["rebase", a.overrides.rebase, d.overrides.rebase],
    ["fix", a.overrides.fix, d.overrides.fix],
    ["review", a.overrides.review, d.overrides.review],
  ] as const) {
    // A task's model, or an empty mapping: the task runs the repo's default, not the
    // workspace's override, whatever provider that is by then.
    if (taskModelEquals(own, inherited)) continue;
    overrides.push([
      name,
      outMap(
        Option.isSome(own)
          ? [
              ["provider", str(own.value.provider)],
              ["model", str(own.value.model)],
            ]
          : [],
      ),
    ]);
  }
  if (overrides.length > 0) agent.push(["overrides", outMap(overrides)]);
  if (agent.length > 0) entries.push(["agent", outMap(agent)]);
  if (!arraysEqual(s.verify, defaults.verify)) entries.push(["verify", outSeq(s.verify.map(str))]);
  const fixCi: Array<readonly [string, Out]> = [];
  if (s.fix_ci.enabled !== defaults.fix_ci.enabled) {
    fixCi.push(["enabled", plain(String(s.fix_ci.enabled))]);
  }
  if (s.fix_ci.attempts !== defaults.fix_ci.attempts) {
    fixCi.push(["attempts", plain(String(s.fix_ci.attempts))]);
  }
  if (fixCi.length > 0) entries.push(["fix_ci", outMap(fixCi)]);
  if (!arraysEqual(s.branches, defaults.branches)) {
    entries.push(["branches", outSeq(s.branches.map(str))]);
  }
  if (!arraysEqual(s.up_to_date_paths, defaults.up_to_date_paths)) {
    entries.push(["up_to_date_paths", outSeq(s.up_to_date_paths.map(str))]);
  }
  if (!reviewIsEmpty(s.review)) entries.push(["review", reviewOut(s.review)]);
  return `# MergeLoop reads this file from the default branch. ${HEADER_END}\n${emit(outMap(entries))}`;
};

/** Whether `file` is these settings as `toYaml` writes them, whatever its comments say. */
export const writtenIn = (s: RepoSettings, file: string, defaults: RepoSettings): boolean =>
  arraysEqual(settingsLines(file), settingsLines(toYaml(s, defaults)));

/** Whether `toYaml` would lose a comment of `file`, other than the header it writes itself. */
export const losesCommentsOf = (s: RepoSettings, file: string, defaults: RepoSettings): boolean => {
  const written = lines(toYaml(s, defaults));
  return lines(file)
    .filter((l) => l.includes("#") && !l.endsWith(HEADER_END))
    .some((l) => !written.includes(l));
};

/**
 * The lines of a file that set something: neither blank, a comment, nor the version, which only
 * an empty file leaves out.
 */
const settingsLines = (file: string): Array<string> =>
  lines(file).filter((l) => {
    const t = trim(l);
    return t !== "" && !t.startsWith("#") && t !== "version: 1";
  });

// ---------------------------------------------------------------------------------------------
// Reading: serde_yaml 0.9's `from_str::<Option<RepoConfig>>`.
//
// serde_yaml types a scalar by what the field asks for, not by the YAML schema: a string field
// takes any scalar as written (`label: 123` is "123", `~` and empty are `None` for an optional
// field), a bool field only a plain `true`/`True`/`TRUE`/`false`/..., an integer field only a
// plain decimal, `0x`, `0o` or `0b` integer. Errors name the field's path and the line and
// column of the value, and messages are serde's.

/** The file as written: every setting optional, the empty file included. */
interface RepoConfig {
  readonly version: number | undefined;
  readonly label: string | undefined;
  readonly batch_size: number | undefined;
  /** `resolver` is its name from before a task could override its model. */
  readonly agent: AgentConfig;
  readonly verify: ReadonlyArray<string> | undefined;
  readonly fix_ci: FixCiConfig;
  readonly branches: ReadonlyArray<string> | undefined;
  readonly up_to_date_paths: ReadonlyArray<string> | undefined;
  readonly review: ReviewOverrides | undefined;
}

interface AgentConfig {
  readonly provider: Provider | undefined;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly overrides: ModelOverridesConfig;
}

interface ModelOverridesConfig {
  readonly rebase: TaskModelConfig | undefined;
  readonly fix: TaskModelConfig | undefined;
  readonly review: TaskModelConfig | undefined;
}

interface TaskModelConfig {
  readonly provider: Provider | undefined;
  readonly model: string | undefined;
}

interface FixCiConfig {
  readonly enabled: boolean | undefined;
  readonly attempts: number | undefined;
}

const EMPTY_AGENT: AgentConfig = {
  provider: undefined,
  model: undefined,
  effort: undefined,
  overrides: { rebase: undefined, fix: undefined, review: undefined },
};

const EMPTY_CONFIG: RepoConfig = {
  version: undefined,
  label: undefined,
  batch_size: undefined,
  agent: EMPTY_AGENT,
  verify: undefined,
  fix_ci: { enabled: undefined, attempts: undefined },
  branches: undefined,
  up_to_date_paths: undefined,
  review: undefined,
};

/** A libyaml mark: 0-based line and column, in chars. */
interface Mark {
  readonly line: number;
  readonly column: number;
}

type Style = "plain" | "single" | "double" | "literal" | "folded";

/** A node of the document, as libyaml's events give it, aliases resolved lazily. */
type Node =
  | {
      readonly kind: "scalar";
      readonly value: string;
      readonly style: Style;
      readonly tag: string | undefined;
      readonly mark: Mark;
    }
  | {
      readonly kind: "seq";
      readonly items: ReadonlyArray<Node>;
      readonly tag: string | undefined;
      readonly mark: Mark;
    }
  | {
      readonly kind: "map";
      readonly entries: ReadonlyArray<readonly [Node, Node]>;
      readonly tag: string | undefined;
      readonly mark: Mark;
    }
  | { readonly kind: "alias"; readonly target: Node | undefined; readonly mark: Mark }
  | { readonly kind: "void"; readonly mark: Mark }
  /** Where libyaml's events stop at a syntax error: serde_yaml reads up to it, then fails with it. */
  | { readonly kind: "broken"; readonly error: YamlError; readonly mark: Mark };

/** A serde_yaml error. `message` ones take the position of the value they came from. */
class YamlError extends Error {
  readonly kind: "message" | "other";
  readonly msg: string;
  readonly mark: Mark | undefined;
  pos: { mark: Mark; path: string } | undefined = undefined;
  constructor(kind: "message" | "other", msg: string, mark?: Mark) {
    super(msg);
    this.kind = kind;
    this.msg = msg;
    this.mark = mark;
  }

  display(): string {
    const at = (m: Mark | undefined) =>
      m !== undefined && (m.line !== 0 || m.column !== 0)
        ? ` at line ${m.line + 1} column ${m.column + 1}`
        : "";
    if (this.kind === "message" && this.pos !== undefined) {
      const prefix = this.pos.path === "." ? "" : `${this.pos.path}: `;
      return `${prefix}${this.msg}${at(this.pos.mark)}`;
    }
    return `${this.msg}${at(this.mark)}`;
  }
}

const custom = (msg: string): YamlError => new YamlError("message", msg);

/** serde_yaml's `fix_mark`: a message without a position takes this one. */
const fixMark = <T>(mark: Mark, path: string, f: () => T): T => {
  try {
    return f();
  } catch (e) {
    if (e instanceof YamlError && e.kind === "message" && e.pos === undefined) {
      e.pos = { mark, path };
    }
    throw e;
  }
};

const childPath = (path: string, key: string): string => (path === "." ? key : `${path}.${key}`);
const unknownPath = (path: string): string => (path === "." ? "?" : `${path}.?`);
const seqPath = (path: string, index: number): string => `${path}[${index}]`;

const TAG_NULL = "tag:yaml.org,2002:null";
const TAG_BOOL = "tag:yaml.org,2002:bool";
const TAG_INT = "tag:yaml.org,2002:int";
const TAG_FLOAT = "tag:yaml.org,2002:float";

/** What serde_yaml's `visit_scalar` makes of a scalar, before the field's type sees it. */
type Visited =
  | { readonly t: "unit" }
  | { readonly t: "bool"; readonly v: boolean }
  | { readonly t: "u64" | "i64" | "u128" | "i128"; readonly v: bigint }
  | { readonly t: "f64"; readonly v: number }
  | { readonly t: "str"; readonly v: string };

const U64_MAX = 18446744073709551615n;
const I64_MIN = -9223372036854775808n;
const U128_MAX = (1n << 128n) - 1n;
const I128_MIN = -(1n << 127n);

const parseNull = (v: string): boolean => v === "null" || v === "Null" || v === "NULL" || v === "~";

const parseBool = (v: string): boolean | undefined =>
  v === "true" || v === "True" || v === "TRUE"
    ? true
    : v === "false" || v === "False" || v === "FALSE"
      ? false
      : undefined;

const RADIX_DIGITS: Record<number, RegExp> = {
  2: /^\+?[01]+$/,
  8: /^\+?[0-7]+$/,
  10: /^\+?[0-9]+$/,
  16: /^\+?[0-9a-fA-F]+$/,
};
const RADIX_PREFIX: Record<number, string> = { 2: "0b", 8: "0o", 10: "", 16: "0x" };

/** Rust's `from_str_radix` for an integer type of `[min, max]`. */
const fromStrRadix = (s: string, radix: number, min: bigint, max: bigint): bigint | undefined => {
  const negative = s.startsWith("-");
  const body = negative ? s.slice(1) : s;
  if (negative && min === 0n) return undefined;
  const digits = RADIX_DIGITS[radix];
  if (digits === undefined || !digits.test(body) || (negative && body.startsWith("+"))) {
    return undefined;
  }
  const magnitude = BigInt(`${RADIX_PREFIX[radix]}${body.replace(/^\+/, "")}`);
  const n = negative ? -magnitude : magnitude;
  return n < min || n > max ? undefined : n;
};

const digitsButNotNumber = (scalar: string): boolean => {
  const s = scalar.startsWith("-") || scalar.startsWith("+") ? scalar.slice(1) : scalar;
  return s.length > 1 && s.startsWith("0") && /^[0-9]+$/.test(s.slice(1));
};

const startsWithSign = (s: string): boolean => s.startsWith("+") || s.startsWith("-");

const parseUnsignedInt = (scalar: string, max: bigint): bigint | undefined => {
  const unpositive = scalar.startsWith("+") ? scalar.slice(1) : scalar;
  for (const [prefix, radix] of [
    ["0x", 16],
    ["0o", 8],
    ["0b", 2],
  ] as const) {
    if (unpositive.startsWith(prefix)) {
      const rest = unpositive.slice(2);
      if (startsWithSign(rest)) return undefined;
      const n = fromStrRadix(rest, radix, 0n, max);
      if (n !== undefined) return n;
    }
  }
  if (startsWithSign(unpositive)) return undefined;
  if (digitsButNotNumber(scalar)) return undefined;
  return fromStrRadix(unpositive, 10, 0n, max);
};

const parseNegativeInt = (scalar: string, min: bigint, max: bigint): bigint | undefined => {
  for (const [prefix, radix] of [
    ["-0x", 16],
    ["-0o", 8],
    ["-0b", 2],
  ] as const) {
    if (scalar.startsWith(prefix)) {
      const n = fromStrRadix(`-${scalar.slice(3)}`, radix, min, max);
      if (n !== undefined) return n;
    }
  }
  if (digitsButNotNumber(scalar)) return undefined;
  return fromStrRadix(scalar, 10, min, max);
};

/** Rust's `str::parse::<f64>` after serde_yaml's own `.inf`/`.nan` spellings; finite only. */
const parseF64 = (scalar: string): number | undefined => {
  let unpositive = scalar;
  if (scalar.startsWith("+")) {
    unpositive = scalar.slice(1);
    if (startsWithSign(unpositive)) return undefined;
  }
  if (unpositive === ".inf" || unpositive === ".Inf" || unpositive === ".INF") return Infinity;
  if (scalar === "-.inf" || scalar === "-.Inf" || scalar === "-.INF") return -Infinity;
  if (scalar === ".nan" || scalar === ".NaN" || scalar === ".NAN") return Number.NaN;
  if (!/^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(unpositive)) {
    return undefined;
  }
  const n = Number(unpositive);
  return Number.isFinite(n) ? n : undefined;
};

const visitInt = (v: string): Visited | undefined => {
  const u = parseUnsignedInt(v, U64_MAX);
  if (u !== undefined) return { t: "u64", v: u };
  const i = parseNegativeInt(v, I64_MIN, 0n);
  if (i !== undefined) return { t: "i64", v: i };
  const u128 = parseUnsignedInt(v, U128_MAX);
  if (u128 !== undefined) return { t: "u128", v: u128 };
  const i128 = parseNegativeInt(v, I128_MIN, 0n);
  if (i128 !== undefined) return { t: "i128", v: i128 };
  return undefined;
};

/** serde_yaml's `visit_untagged_scalar`: a plain scalar's type, by YAML 1.2's core schema. */
const visitUntagged = (v: string): Visited => {
  if (v === "" || parseNull(v)) return { t: "unit" };
  const b = parseBool(v);
  if (b !== undefined) return { t: "bool", v: b };
  const int = visitInt(v);
  if (int !== undefined) return int;
  if (!digitsButNotNumber(v)) {
    const f = parseF64(v);
    if (f !== undefined) return { t: "f64", v: f };
  }
  return { t: "str", v };
};

/** serde_yaml's `visit_scalar`. */
const visitScalar = (
  node: { readonly value: string; readonly style: Style; readonly tag: string | undefined },
  taggedAlready: boolean,
): Visited => {
  const v = node.value;
  if (node.tag !== undefined && !taggedAlready) {
    if (node.tag === TAG_BOOL) {
      const b = parseBool(v);
      if (b === undefined) throw invalidValue(unexpectedStr(v), "a boolean");
      return { t: "bool", v: b };
    }
    if (node.tag === TAG_INT) {
      const int = visitInt(v);
      if (int === undefined) throw invalidValue(unexpectedStr(v), "an integer");
      return int;
    }
    if (node.tag === TAG_FLOAT) {
      const f = parseF64(v);
      if (f === undefined) throw invalidValue(unexpectedStr(v), "a float");
      return { t: "f64", v: f };
    }
    if (node.tag === TAG_NULL) {
      if (!parseNull(v)) throw invalidValue(unexpectedStr(v), "null");
      return { t: "unit" };
    }
    if (node.tag.startsWith("!") && node.style === "plain") return visitUntagged(v);
  } else if (node.style === "plain") {
    return visitUntagged(v);
  }
  return { t: "str", v };
};

/** Rust's `{}` of an `f64`: shortest digits, never an exponent. */
const displayF64 = (x: number): string => {
  if (Number.isNaN(x)) return "NaN";
  if (!Number.isFinite(x)) return x < 0 ? "-inf" : "inf";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  const text = Math.abs(x).toString();
  const m = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (m === null) return `${sign}${text}`;
  const digits = `${m[1]}${m[2] ?? ""}`;
  const point = (m[1]?.length ?? 1) + Number(m[3]);
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

const unexpectedStr = (v: string): string => `string ${debugStr(v)}`;

/** serde's `Unexpected` for what a scalar is. */
const unexpected = (v: Visited): string => {
  switch (v.t) {
    case "unit":
      return "unit value";
    case "bool":
      return `boolean \`${v.v}\``;
    case "u64":
    case "i64":
      return `integer \`${v.v}\``;
    case "u128":
    case "i128":
      return `integer \`${v.v}\` as ${v.t}`;
    case "f64": {
      const text = displayF64(v.v);
      return `floating point \`${Number.isFinite(v.v) && !text.includes(".") ? `${text}.0` : text}\``;
    }
    case "str":
      return unexpectedStr(v.v);
  }
};

const invalidType = (what: string, expected: string): YamlError =>
  custom(`invalid type: ${what}, expected ${expected}`);
const invalidValue = (what: string, expected: string): YamlError =>
  custom(`invalid value: ${what}, expected ${expected}`);

const EOF = (): YamlError => new YamlError("other", "EOF while parsing a value");

/** serde_yaml's `invalid_type` of the node a field could not take. */
const invalidTypeOf = (node: Node, expected: string): YamlError => {
  switch (node.kind) {
    case "scalar":
      return invalidType(unexpected(visitScalar(node, false)), expected);
    case "seq":
      return invalidType("sequence", expected);
    case "map":
      return invalidType("map", expected);
    case "alias":
    case "void":
      return EOF();
    case "broken":
      return node.error;
  }
};

/** serde's `OneOf`. */
const oneOf = (names: ReadonlyArray<string>): string => {
  const q = names.map((n) => `\`${n}\``);
  if (q.length === 1) return q[0] ?? "";
  if (q.length === 2) return `${q[0]} or ${q[1]}`;
  return `one of ${q.join(", ")}`;
};

const unknownVariant = (v: string, variants: ReadonlyArray<string>): YamlError =>
  custom(
    variants.length === 0
      ? `unknown variant \`${v}\`, there are no variants`
      : `unknown variant \`${v}\`, expected ${oneOf(variants)}`,
  );

/** Where serde_yaml is in the document. */
interface Ctx {
  readonly path: string;
  /** Rust's `remaining_depth`: nesting left before `recursion limit exceeded`. */
  readonly depth: number;
  /** Inside a `!tag` enum, where the tag has been read. */
  readonly tagged: boolean;
  /** Alias jumps so far and the most allowed, against "billion laughs". */
  readonly jumps: { count: number; readonly limit: number };
}

/** An alias's target, as serde_yaml's `jump` reaches it. */
const jump = (node: Node & { readonly kind: "alias" }, ctx: Ctx): readonly [Node, Ctx] => {
  ctx.jumps.count += 1;
  if (ctx.jumps.count > ctx.jumps.limit) throw new YamlError("other", "repetition limit exceeded");
  if (node.target === undefined) throw new YamlError("other", "unknown anchor", node.mark);
  return [node.target, { ...ctx, tagged: false }];
};

const nest = (node: Node, ctx: Ctx): Ctx => {
  if (ctx.depth === 0) throw new YamlError("other", "recursion limit exceeded", node.mark);
  return { ...ctx, depth: ctx.depth - 1 };
};

/** `deserialize_str`: any scalar, as written. `visit` may refuse it with a message. */
const deStr = <T>(node: Node, ctx: Ctx, expected: string, visit: (s: string) => T): T => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    return deStr(target, next, expected, visit);
  }
  return fixMark(node.mark, ctx.path, () => {
    if (node.kind === "scalar") return visit(node.value);
    throw invalidTypeOf(node, expected);
  });
};

const deString = (node: Node, ctx: Ctx): string => deStr(node, ctx, "a string", (s) => s);

/** A plain scalar, or a literal one with the type's `!!tag`. */
const plainOrTaggedLiteral = (tag: string, node: Node & { readonly kind: "scalar" }, ctx: Ctx) =>
  node.style === "plain" || (node.style === "literal" && node.tag === tag && !ctx.tagged);

const deBool = (node: Node, ctx: Ctx): boolean => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    return deBool(target, next);
  }
  return fixMark(node.mark, ctx.path, () => {
    if (node.kind === "scalar" && plainOrTaggedLiteral(TAG_BOOL, node, ctx)) {
      const b = parseBool(node.value);
      if (b !== undefined) return b;
    }
    throw invalidTypeOf(node, "a boolean");
  });
};

/** `deserialize_u64` into an unsigned type of `max`, named `expected`. */
const deUnsigned = (node: Node, ctx: Ctx, expected: string, max: bigint): bigint => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    return deUnsigned(target, next, expected, max);
  }
  return fixMark(node.mark, ctx.path, () => {
    if (node.kind === "scalar" && plainOrTaggedLiteral(TAG_INT, node, ctx)) {
      const n = parseUnsignedInt(node.value, U64_MAX);
      if (n !== undefined) {
        if (n > max) throw invalidValue(`integer \`${n}\``, expected);
        return n;
      }
    }
    throw invalidTypeOf(node, expected);
  });
};

const deU32 = (node: Node, ctx: Ctx): number => Number(deUnsigned(node, ctx, "u32", 4294967295n));

/**
 * A `usize`: any `u64`. One past `Number.MAX_SAFE_INTEGER` is out of a JS number's exact range,
 * and every batch that large batches the whole queue, so it reads as the largest safe one.
 */
const deUsize = (node: Node, ctx: Ctx): number => {
  const n = deUnsigned(node, ctx, "usize", U64_MAX);
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n);
};

/** `deserialize_option`: `~`, `null` and the empty plain scalar are `None`. */
const deOption = <T>(node: Node, ctx: Ctx, some: (node: Node, ctx: Ctx) => T): T | undefined => {
  switch (node.kind) {
    case "broken":
      throw node.error;
    case "alias": {
      const [target, next] = jump(node, ctx);
      return deOption(target, next, some);
    }
    case "scalar": {
      let isSome: boolean;
      if (node.style !== "plain") {
        isSome = true;
      } else if (node.tag !== undefined && !ctx.tagged) {
        if (node.tag === TAG_NULL) {
          if (!parseNull(node.value)) throw invalidValue(unexpectedStr(node.value), "null");
          isSome = false;
        } else {
          isSome = true;
        }
      } else {
        isSome = node.value !== "" && !parseNull(node.value);
      }
      return isSome ? some(node, ctx) : undefined;
    }
    case "seq":
    case "map":
      return some(node, ctx);
    case "void":
      return undefined;
  }
};

/** `deserialize_unit`, as a `!tag` enum's unit variant reads what follows its tag. */
const deUnit = (node: Node, ctx: Ctx): void => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    deUnit(target, next);
    return;
  }
  fixMark(node.mark, ctx.path, () => {
    switch (node.kind) {
      case "scalar": {
        const isNull =
          node.style !== "plain"
            ? false
            : node.tag !== undefined && !ctx.tagged
              ? node.tag === TAG_NULL && parseNull(node.value)
              : node.value === "" || parseNull(node.value);
        if (!isNull) throw invalidValue(unexpectedStr(node.value), "null");
        return;
      }
      case "void":
        return;
      case "seq":
      case "map":
        throw invalidTypeOf(node, "unit");
    }
  });
};

/** libyaml's tag as an enum's variant: a local `!tag`, without its `!`. */
const parseTag = (tag: string | undefined): string | undefined =>
  tag?.startsWith("!") ? (tag.length > 1 ? tag.slice(1) : tag) : undefined;

/** `deserialize_enum` of a unit-only enum: a scalar names the variant, or a `!tag` does. */
const deEnum = <V extends string>(node: Node, ctx: Ctx, variants: ReadonlyArray<V>): V => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    return deEnum(target, next, variants);
  }
  const identify = (s: string): V => {
    const v = variants.find((x) => x === s);
    if (v === undefined) throw unknownVariant(s, variants);
    return v;
  };
  if (node.kind === "void") throw EOF();
  // A `!tag` names the variant. serde_yaml returns from inside its `fix_mark` here, so an unknown
  // one takes the position of the value around it.
  const tag = parseTag(node.tag);
  if (tag !== undefined) {
    const v = identify(tag);
    deUnit(node, { ...ctx, tagged: true });
    return v;
  }
  return fixMark(node.mark, ctx.path, () => {
    switch (node.kind) {
      case "scalar":
        return deStr(node, ctx, "variant identifier", identify);
      case "seq":
        throw invalidType("sequence", "a YAML tag starting with '!'");
      case "map":
        throw invalidType("map", "a YAML tag starting with '!'");
    }
  });
};

/** `deserialize_seq` into a `Vec`. */
const deSeq = <T>(node: Node, ctx: Ctx, item: (node: Node, ctx: Ctx) => T): Array<T> => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    return deSeq(target, next, item);
  }
  return fixMark(node.mark, ctx.path, () => {
    if (node.kind === "seq") {
      const inner = nest(node, ctx);
      return node.items.map((n, i) =>
        item(n, { ...inner, path: seqPath(ctx.path, i), tagged: false }),
      );
    }
    if (
      node.kind === "void" ||
      (node.kind === "scalar" && node.value === "" && node.style === "plain")
    ) {
      return [];
    }
    throw invalidTypeOf(node, "a sequence");
  });
};

/**
 * `deserialize_map`: each entry's key read by `key` at the map's path, its value by `value` at
 * the key's. An empty plain scalar is an empty map.
 */
const deMap = (
  node: Node,
  ctx: Ctx,
  expected: string,
  key: (node: Node, ctx: Ctx) => string,
  value: (key: string, node: Node, ctx: Ctx) => void,
): void => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    deMap(target, next, expected, key, value);
    return;
  }
  fixMark(node.mark, ctx.path, () => {
    if (node.kind === "map") {
      const inner = { ...nest(node, ctx), tagged: false };
      for (const [k, v] of node.entries) {
        const name = key(k, inner);
        const path = k.kind === "scalar" ? childPath(ctx.path, k.value) : unknownPath(ctx.path);
        value(name, v, { ...inner, path });
      }
      return;
    }
    if (
      node.kind === "void" ||
      (node.kind === "scalar" && node.value === "" && node.style === "plain")
    ) {
      return;
    }
    throw invalidTypeOf(node, expected);
  });
};

/**
 * A `#[serde(deny_unknown_fields)]` struct: `fields` names each field, then its aliases. A field
 * twice is an error, an alias counting as its field.
 */
const deStruct = (
  node: Node,
  ctx: Ctx,
  name: string,
  fields: ReadonlyArray<readonly [field: string, ...aliases: ReadonlyArray<string>]>,
  value: (field: string, node: Node, ctx: Ctx) => void,
): void => {
  const names = fields.flat();
  const seen = new Set<string>();
  deMap(
    node,
    ctx,
    `struct ${name}`,
    (k, kctx) =>
      deStr(k, kctx, "field identifier", (s) => {
        const field = fields.find((f) => f.includes(s))?.[0];
        if (field === undefined) {
          throw custom(
            names.length === 0
              ? `unknown field \`${s}\`, there are no fields`
              : `unknown field \`${s}\`, expected ${oneOf(names)}`,
          );
        }
        return field;
      }),
    (field, v, vctx) => {
      if (seen.has(field)) throw custom(`duplicate field \`${field}\``);
      seen.add(field);
      value(field, v, vctx);
    },
  );
};

/** serde's `Content`, as an untagged enum buffers a value before it tries each variant. */
type Content = Visited | { readonly t: "none" } | { readonly t: "seq" } | { readonly t: "map" };

/** `deserialize_any` into `Content`. */
const deAny = (node: Node, ctx: Ctx): Content => {
  if (node.kind === "broken") throw node.error;
  if (node.kind === "alias") {
    const [target, next] = jump(node, ctx);
    return deAny(target, next);
  }
  return fixMark(node.mark, ctx.path, (): Content => {
    if (node.kind === "void") return { t: "none" };
    if (!ctx.tagged && parseTag(node.tag) !== undefined) {
      throw custom("untagged and internally tagged enums do not support enum input");
    }
    switch (node.kind) {
      case "scalar": {
        const v = visitScalar(node, ctx.tagged);
        if (v.t === "u128" || v.t === "i128") {
          throw invalidType(unexpected(v), "any value");
        }
        return v;
      }
      case "seq": {
        const inner = { ...nest(node, ctx), tagged: false };
        node.items.forEach((n, i) => {
          deAny(n, { ...inner, path: seqPath(ctx.path, i) });
        });
        return { t: "seq" };
      }
      case "map": {
        const inner = { ...nest(node, ctx), tagged: false };
        for (const [k, v] of node.entries) {
          deAny(k, inner);
          const path = k.kind === "scalar" ? childPath(ctx.path, k.value) : unknownPath(ctx.path);
          deAny(v, { ...inner, path });
        }
        return { t: "map" };
      }
    }
  });
};

/** A bar as written, `BarText`: a `u8` percent, or a string (serde's `untagged`), then `TryFrom`. */
const deBar = (node: Node, ctx: Ctx): Bar => {
  const content = deAny(node, ctx);
  let percent: number | undefined;
  if ((content.t === "u64" || content.t === "i64") && content.v >= 0n && content.v <= 255n) {
    percent = Number(content.v);
  }
  if (percent !== undefined) {
    if (percent >= BAR_MIN && percent <= 100) return barFrom(percent);
    throw custom(`${percent} is not a percent from ${BAR_MIN} to 100`);
  }
  if (content.t === "str") {
    if (content.v === "always_ask") return BAR_ALWAYS;
    throw custom(`${debugStr(content.v)} is not a percent or \`always_ask\``);
  }
  throw custom("data did not match any variant of untagged enum BarText");
};

const PROVIDERS: ReadonlyArray<Provider> = Provider.literals;

const deProvider = (node: Node, ctx: Ctx): Provider | undefined =>
  deOption(node, ctx, (n, c) => deEnum(n, c, PROVIDERS));

const deOptString = (node: Node, ctx: Ctx): string | undefined => deOption(node, ctx, deString);

const deTaskModel = (node: Node, ctx: Ctx): TaskModelConfig => {
  let provider: Provider | undefined;
  let model: string | undefined;
  deStruct(node, ctx, "TaskModelConfig", [["provider"], ["model"]], (field, v, c) => {
    if (field === "provider") provider = deProvider(v, c);
    else model = deOptString(v, c);
  });
  return { provider, model };
};

const deModelOverrides = (node: Node, ctx: Ctx): ModelOverridesConfig => {
  const tasks: { -readonly [K in keyof ModelOverridesConfig]: TaskModelConfig | undefined } = {
    rebase: undefined,
    fix: undefined,
    review: undefined,
  };
  deStruct(node, ctx, "ModelOverridesConfig", [["rebase"], ["fix"], ["review"]], (field, v, c) => {
    tasks[field as keyof ModelOverridesConfig] = deOption(v, c, deTaskModel);
  });
  return tasks;
};

const deAgent = (node: Node, ctx: Ctx): AgentConfig => {
  let provider: Provider | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let overrides = EMPTY_AGENT.overrides;
  deStruct(
    node,
    ctx,
    "AgentConfig",
    [["provider"], ["model"], ["effort"], ["overrides"]],
    (field, v, c) => {
      if (field === "provider") provider = deProvider(v, c);
      else if (field === "model") model = deOptString(v, c);
      else if (field === "effort") effort = deOptString(v, c);
      else overrides = deModelOverrides(v, c);
    },
  );
  return { provider, model, effort, overrides };
};

const deFixCi = (node: Node, ctx: Ctx): FixCiConfig => {
  let enabled: boolean | undefined;
  let attempts: number | undefined;
  deStruct(node, ctx, "FixCiConfig", [["enabled"], ["attempts"]], (field, v, c) => {
    if (field === "enabled") enabled = deOption(v, c, deBool);
    else attempts = deOption(v, c, deU32);
  });
  return { enabled, attempts };
};

const deBars = (node: Node, ctx: Ctx): Bars => {
  const bars: { [K in Kind]?: Bar } = {};
  let kind: Kind = "other";
  deMap(
    node,
    ctx,
    "a map",
    (k, kctx) => {
      kind = deEnum(k, kctx, KIND_ALL);
      return kind;
    },
    (_k, v, c) => {
      bars[kind] = deBar(v, c);
    },
  );
  // In `Kind` order, as a `BTreeMap` holds them.
  const ordered: { [K in Kind]?: Bar } = {};
  for (const k of KIND_ALL) {
    const bar = bars[k];
    if (bar !== undefined) ordered[k] = bar;
  }
  return ordered;
};

const deReview = (node: Node, ctx: Ctx): ReviewOverrides => {
  let enabled: boolean | undefined;
  let bars: Bars = {};
  let requireResolved: boolean | undefined;
  let depth: Depth | undefined;
  deStruct(
    node,
    ctx,
    "ReviewOverrides",
    [["enabled"], ["bars"], ["require_resolved"], ["depth"]],
    (field, v, c) => {
      if (field === "enabled") enabled = deOption(v, c, deBool);
      else if (field === "bars") bars = deBars(v, c);
      else if (field === "require_resolved") requireResolved = deOption(v, c, deBool);
      else depth = deOption(v, c, (n, c2) => deEnum(n, c2, DEPTH_ALL));
    },
  );
  return {
    enabled: Option.fromUndefinedOr(enabled),
    bars,
    require_resolved: Option.fromUndefinedOr(requireResolved),
    depth: Option.fromUndefinedOr(depth),
  };
};

const deRepoConfig = (node: Node, ctx: Ctx): RepoConfig => {
  const c: { -readonly [K in keyof RepoConfig]: RepoConfig[K] } = { ...EMPTY_CONFIG };
  deStruct(
    node,
    ctx,
    "RepoConfig",
    [
      ["version"],
      ["label"],
      ["batch_size"],
      ["agent", "resolver"],
      ["verify"],
      ["fix_ci"],
      ["branches"],
      ["up_to_date_paths"],
      ["review"],
    ],
    (field, v, vctx) => {
      switch (field) {
        case "version":
          c.version = deOption(v, vctx, deU32);
          break;
        case "label":
          c.label = deOptString(v, vctx);
          break;
        case "batch_size":
          c.batch_size = deOption(v, vctx, deUsize);
          break;
        case "agent":
          c.agent = deAgent(v, vctx);
          break;
        case "verify":
          c.verify = deOption(v, vctx, (n, c2) => deSeq(n, c2, deString));
          break;
        case "fix_ci":
          c.fix_ci = deFixCi(v, vctx);
          break;
        case "branches":
          c.branches = deOption(v, vctx, (n, c2) => deSeq(n, c2, deString));
          break;
        case "up_to_date_paths":
          c.up_to_date_paths = deOption(v, vctx, (n, c2) => deSeq(n, c2, deString));
          break;
        default:
          c.review = deOption(v, vctx, deReview);
      }
    },
  );
  return c;
};

/** libyaml's line breaks: `\n`, `\r`, U+0085, U+2028 and U+2029. It reads `\r\n` as one. */
const isBreakCode = (ch: number): boolean =>
  ch === 0x0a || ch === 0x0d || ch === 0x85 || ch === 0x2028 || ch === 0x2029;

/** Line and column of `offset` in `text`, as libyaml counts them. */
const markAt = (text: string, offset: number): Mark => {
  let line = 0;
  let column = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0d && text.charCodeAt(i + 1) === 0x0a) continue;
    if (isBreakCode(ch)) {
      line += 1;
      column = 0;
    } else if (ch < 0xdc00 || ch > 0xdfff) {
      column += 1;
    }
  }
  return { line, column };
};

/** The byte offset of the first char libyaml's reader refuses, if there is one. */
const controlCharAt = (text: string): number | undefined => {
  let bytes = 0;
  for (const c of text) {
    const cp = c.codePointAt(0) ?? 0;
    const allowed =
      cp === 0x09 ||
      cp === 0x0a ||
      cp === 0x0d ||
      (cp >= 0x20 && cp <= 0x7e) ||
      cp === 0x85 ||
      (cp >= 0xa0 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) ||
      cp >= 0x10000;
    if (!allowed) return bytes;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return undefined;
};

/** The `yaml` lexer's tokens with their offsets, its zero-width markers left out. */
const lexed = (
  text: string,
): Array<{
  readonly at: number;
  readonly token: string;
  readonly type: ReturnType<typeof CST.tokenType>;
}> => {
  const out: Array<{ at: number; token: string; type: ReturnType<typeof CST.tokenType> }> = [];
  let offset = 0;
  for (const token of new Lexer().lex(text)) {
    const type = CST.tokenType(token);
    out.push({ at: offset, token, type });
    if (type !== "doc-mode" && type !== "flow-error-end" && type !== "scalar")
      offset += token.length;
  }
  return out;
};

/**
 * `text` with libyaml's line breaks as the `yaml` package's: a lone `\r` and U+0085 as `\n`, and
 * U+2028 and U+2029 as `\n` but inside a quoted scalar, which keeps them as libyaml does. Outside
 * one, a byte order mark that starts a line as a space: libyaml skips it there, a column on.
 * Of the same length, so offsets hold.
 */
const libyamlBreaks = (text: string): string => {
  const lf = text.replace(/\r(?!\n)|\u0085/g, "\n");
  if (!/[\u2028\u2029\ufeff]/.test(lf)) return lf;
  let out = "";
  for (const { token, type } of lexed(lf)) {
    if (type === "doc-mode" || type === "flow-error-end" || type === "scalar") continue;
    out +=
      type === "single-quoted-scalar" || type === "double-quoted-scalar"
        ? token
        : token
            .replace(/[\u2028\u2029]/g, "\n")
            .replace(/\ufeff/g, (bom, i: number) =>
              (i === 0 ? (out.at(-1) ?? "\n") : token[i - 1]) === "\n" ? " " : bom,
            );
  }
  return out.length === lf.length ? out : lf;
};

/** Text the `yaml` package reads, and the way back to offsets in the text it came from. */
interface Spaced {
  readonly text: string;
  readonly original: (offset: number) => number;
}

/** The way back from text with `count` spaces put at each `at` of it, in order. */
const backFrom =
  (placed: ReadonlyArray<readonly [at: number, count: number]>) =>
  (offset: number): number => {
    let shift = 0;
    for (const [at, count] of placed) {
      if (at >= offset) break;
      shift += Math.min(count, offset - at);
    }
    return offset - shift;
  };

/** libyaml's anchor and alias names: ASCII letters, digits, `-` and `_`. */
const isAnchorChar = (c: string | undefined): boolean => c !== undefined && /[0-9A-Za-z_-]/.test(c);

/** What may follow an anchor or alias name in libyaml. */
const isAnchorEnd = (c: string | undefined): boolean =>
  c === undefined || " \t\n\r?:,]}%@`".includes(c);

/**
 * The text with a space where libyaml ends a token the `yaml` package does not: after an anchor
 * or alias name (`*k: 80`) and, in a flow collection, after the `:` that follows one, which
 * libyaml reads there as a value indicator; and before a comment right after a token
 * (`'x'#c`), which libyaml takes. A name libyaml refuses is left for `libyamlScanError`.
 */
const libyamlSpacing = (text: string): Spaced => {
  const inserts: Array<number> = [];
  let flow = 0;
  for (const { at, token, type } of lexed(text)) {
    const before = text[at - 1];
    if (type === "comment" && before !== undefined && !" \t\n\r".includes(before)) inserts.push(at);
    if (type === "flow-seq-start" || type === "flow-map-start") flow += 1;
    if (type === "flow-seq-end" || type === "flow-map-end") flow = Math.max(0, flow - 1);
    if (type !== "anchor" && type !== "alias") continue;
    let n = 1;
    while (n < token.length && isAnchorChar(token[n])) n++;
    if (n === 1 || n === token.length || !isAnchorEnd(text[at + n])) continue;
    inserts.push(at + n);
    const after = text[at + n + 1];
    if (flow > 0 && text[at + n] === ":" && after !== undefined && !" \t\n\r".includes(after)) {
      inserts.push(at + n + 1);
    }
  }
  let out = "";
  let from = 0;
  const placed: Array<readonly [number, number]> = [];
  for (const at of inserts) {
    out += text.slice(from, at);
    placed.push([out.length, 1]);
    out += " ";
    from = at;
  }
  return { text: out + text.slice(from), original: backFrom(placed) };
};

/** Where a node's event starts: at its anchor or tag when it has them, as libyaml marks it. */
const propsStart = (text: string, start: number, props: number): number => {
  let at = start;
  for (let n = 0; n < props; n++) {
    let i = at;
    while (i > 0 && /\s/.test(text[i - 1] ?? "")) i--;
    let j = i;
    while (j > 0 && !/\s/.test(text[j - 1] ?? "")) j--;
    const token = text.slice(j, i);
    if (!token.startsWith("&") && !token.startsWith("!")) break;
    at = j;
  }
  return at;
};

/**
 * The document's nodes as serde_yaml sees its events. Anchors resolve to the latest before. A node
 * from `stop.at` on, and the end of a collection still open there, is `broken` with its error.
 */
const toNodes = (
  doc: YamlDocument.Parsed,
  text: string,
  markOf: (offset: number) => Mark,
  stop:
    | { readonly at: number; readonly error: YamlError; readonly keyOnly: number | undefined }
    | undefined,
): { root: Node; events: number } => {
  let keyOnly = stop?.keyOnly;
  const anchors = new Map<string, Node>();
  let events = 0;
  const cut = stop?.at ?? Number.POSITIVE_INFINITY;
  const broken =
    stop === undefined
      ? undefined
      : ({ kind: "broken", error: stop.error, mark: markOf(stop.at) } as const);
  /** A collection libyaml has not closed by the error. */
  const open = (n: YamlNode) => (n.range?.[1] ?? 0) >= cut;
  const mark = (n: YamlNode): Mark => {
    // A block mapping starts where its first key does, the key's own anchor or tag included.
    const firstKey = isMap(n) && n.flow !== true ? n.items[0]?.key : undefined;
    const keyStart =
      isScalar(firstKey) || isAlias(firstKey) || isMap(firstKey) || isSeq(firstKey)
        ? keyMarkOffset(firstKey)
        : undefined;
    const start = Math.min(n.range?.[0] ?? 0, keyStart ?? Number.POSITIVE_INFINITY);
    const props = (n.anchor !== undefined ? 1 : 0) + (n.tag !== undefined ? 1 : 0);
    const at = props > 0 && !isAlias(n) ? propsStart(text, start, props) : start;
    return markOf(at);
  };
  function keyMarkOffset(n: YamlNode): number {
    const start = n.range?.[0] ?? 0;
    const props = (n.anchor !== undefined ? 1 : 0) + (n.tag !== undefined ? 1 : 0);
    return props > 0 && !isAlias(n) ? propsStart(text, start, props) : start;
  }
  const convert = (n: unknown): Node => {
    if (broken !== undefined && (isAlias(n) || isScalar(n) || isSeq(n) || isMap(n))) {
      if (keyMarkOffset(n) >= cut) return broken;
    }
    if (isAlias(n)) {
      events += 1;
      return { kind: "alias", target: anchors.get(n.source), mark: mark(n) };
    }
    if (isScalar(n)) {
      events += 1;
      const style: Style =
        n.type === "QUOTE_SINGLE"
          ? "single"
          : n.type === "QUOTE_DOUBLE"
            ? "double"
            : n.type === "BLOCK_LITERAL"
              ? "literal"
              : n.type === "BLOCK_FOLDED"
                ? "folded"
                : "plain";
      const node: Node = {
        kind: "scalar",
        value: typeof n.source === "string" ? n.source : String(n.value ?? ""),
        style,
        tag: n.tag,
        mark: mark(n),
      };
      if (n.anchor !== undefined) anchors.set(n.anchor, node);
      return node;
    }
    if (isSeq(n)) {
      events += 2;
      const items: Array<Node> = [];
      const node: Node = { kind: "seq", items, tag: n.tag, mark: mark(n) };
      if (n.anchor !== undefined) anchors.set(n.anchor, node);
      for (const item of n.items) {
        const converted = convert(item);
        items.push(converted);
        if (converted.kind === "broken") return node;
      }
      if (broken !== undefined && open(n)) items.push(broken);
      return node;
    }
    if (isMap(n) && n.flow !== true && keyOnly !== undefined && keyMarkOffset(n) >= keyOnly) {
      keyOnly = undefined;
      return convert(n.items[0]?.key);
    }
    if (isMap(n)) {
      events += 2;
      const entries: Array<readonly [Node, Node]> = [];
      // `!tag : v` and `&a : v` give the empty key, not the map, their anchor and tag, as libyaml
      // does when nothing but blanks is between them and the `:`.
      const first = n.items[0]?.key;
      const props = (n.anchor !== undefined ? 1 : 0) + (n.tag !== undefined ? 1 : 0);
      const keyProps =
        n.flow !== true &&
        props > 0 &&
        isScalar(first) &&
        first.source === "" &&
        first.anchor === undefined &&
        first.tag === undefined &&
        !text
          .slice(propsStart(text, first.range?.[0] ?? 0, props), first.range?.[0])
          .includes("\n");
      const node: Node = { kind: "map", entries, tag: keyProps ? undefined : n.tag, mark: mark(n) };
      if (n.anchor !== undefined && !keyProps) anchors.set(n.anchor, node);
      for (const [i, pair] of n.items.entries()) {
        let k: Node;
        if (keyProps && i === 0) {
          events += 1;
          k = { kind: "scalar", value: "", style: "plain", tag: n.tag, mark: node.mark };
          if (n.anchor !== undefined) anchors.set(n.anchor, k);
        } else {
          k = convert(pair.key);
        }
        const v = k.kind === "broken" ? k : convert(pair.value);
        entries.push([k, v]);
        if (v.kind === "broken") return node;
      }
      if (broken !== undefined && open(n)) entries.push([broken, broken]);
      return node;
    }
    // An absent key or value is libyaml's empty plain scalar.
    events += 1;
    return {
      kind: "scalar",
      value: "",
      style: "plain",
      tag: undefined,
      mark: { line: 0, column: 0 },
    };
  };
  const root = doc.contents === null ? convert(undefined) : convert(doc.contents);
  return { root, events };
};

/**
 * A libyaml error at `offset`, in the token from `start`; `events` is where libyaml's events stop
 * before it.
 */
interface ScanError {
  readonly offset: number;
  readonly error: YamlError;
  readonly start: number;
  readonly events: number;
}

/**
 * A libyaml scanner error, `problem at mark, context at mark`, or with no context a parser error,
 * `problem at mark`, as serde_yaml shows them.
 */
const libyamlError = (
  markOf: (offset: number) => Mark,
  problem: string,
  at: number,
  context?: readonly [context: string, at: number],
): ScanError => {
  const p = markOf(at);
  const where = (m: Mark) =>
    m.line !== 0 || m.column !== 0 ? ` at line ${m.line + 1} column ${m.column + 1}` : "";
  if (context === undefined) {
    return {
      offset: at,
      error: new YamlError("other", `${problem}${where(p)}`),
      start: at,
      events: at,
    };
  }
  const c = markOf(context[1]);
  const contextWhere = c.line !== p.line || c.column !== p.column ? where(c) : "";
  return {
    offset: at,
    error: new YamlError("other", `${problem}${where(p)}, ${context[0]}${contextWhere}`),
    // The token being scanned gives no event.
    start: Math.min(at, context[1]),
    events: Math.min(at, context[1]),
  };
};

/**
 * Where libyaml's block scalar scanner, reading the lines from `from` with `indent` (0 to detect
 * it) inside a block collection at `parent`, finds a tab where it wants an indentation space.
 */
const blockScalarTab = (
  text: string,
  from: number,
  indent0: number,
  parent: number,
): number | undefined => {
  let indent = indent0;
  let maxIndent = 0;
  let i = from;
  for (;;) {
    const lineStart = i;
    while ((indent === 0 || i - lineStart < indent) && text[i] === " ") i++;
    maxIndent = Math.max(maxIndent, i - lineStart);
    if ((indent === 0 || i - lineStart < indent) && text[i] === "\t") return i;
    const c = text[i];
    if (c === "\n" || c === "\r") {
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (indent === 0) {
      indent = Math.max(maxIndent, parent + 1, 1);
      if (i - lineStart < indent) return undefined;
    }
    if (c === undefined || i - lineStart !== indent) return undefined;
    while (text[i] !== undefined && text[i] !== "\n" && text[i] !== "\r") i++;
    if (text[i] === undefined) return undefined;
    i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
  }
};

/**
 * What libyaml rejects that the `yaml` package's lexer lets through: a tab where libyaml looks
 * for a token in block context (at a line's start, or after `- ` or `? `), a tab indenting the
 * line after a plain scalar less than the scalar's own indentation or indenting a block scalar's
 * line, a first document that starts with `...`, a directive other than `%YAML` or `%TAG` or one
 * libyaml's parser refuses, an anchor name of other chars than libyaml's, and an escape of no
 * Unicode char. Read from the lexer's tokens, keeping libyaml's `simple_key_allowed` and its stack
 * of block indents: after the former, libyaml skips no tab in block context. Stops too where
 * libyaml's root node has ended and another begins, which libyaml reads as a second document.
 * `events` is where libyaml's events stop before an error: it holds back a token that may yet be
 * a simple key until the line it is on ends.
 */
const libyamlScanError = (
  text: string,
  markOf: (offset: number) => Mark,
): ScanError | { readonly offset: number; readonly error: "second document" } | undefined => {
  let flow = 0;
  let simpleKeyAllowed = true;
  let plainNext = false;
  let plain: { indent: number; start: number; broke: boolean } | undefined;
  // libyaml's `indent` and `indents`: the columns of the open block collections.
  let indent = -1;
  const indents: Array<number> = [];
  let lineHasToken = false;
  let nodeStart: number | undefined;
  let afterProps = false;
  let started = false;
  let node = false;
  // A block scalar's header, then its content, the token after the next `scalar` marker.
  let blockHeader: { at: number; indent: number } | undefined;
  let blockContent = false;
  let versionSeen = false;
  const tagHandles = new Set<string>();
  // A flow collection at the root has closed.
  let flowRootClosed = false;
  // libyaml's possible simple keys, one a flow level, and where its last token ended.
  const keys: Array<number | undefined> = [undefined];
  let lastEnd = 0;
  const held = (found: ScanError): ScanError => {
    const line = markOf(lastEnd).line;
    const pending = keys.filter((k): k is number => k !== undefined && markOf(k).line === line);
    return { ...found, events: Math.min(found.events, ...pending) };
  };
  const column = (at: number) => markOf(at).column;
  const unroll = (col: number) => {
    if (flow > 0) return;
    while (indent > col) indent = indents.pop() ?? -1;
  };
  const roll = (col: number) => {
    if (flow > 0 || indent >= col) return;
    indents.push(indent);
    indent = col;
  };
  for (const { at, token, type } of lexed(text)) {
    if (blockContent) {
      blockContent = false;
      const header = blockHeader;
      blockHeader = undefined;
      if (header !== undefined) {
        const tab = blockScalarTab(text, at, header.indent, indent);
        if (tab !== undefined) {
          return held(
            libyamlError(
              markOf,
              "found a tab character where an indentation space is expected",
              tab,
              ["while scanning a block scalar", header.at],
            ),
          );
        }
      }
      simpleKeyAllowed = true;
      lineHasToken = false;
      afterProps = false;
      node = true;
      lastEnd = at + token.length;
      continue;
    }
    switch (type) {
      case "doc-mode":
      case "flow-error-end":
      case "byte-order-mark":
        continue;
      case "newline":
        if (plain !== undefined) plain.broke = true;
        if (flow === 0) simpleKeyAllowed = true;
        lineHasToken = false;
        afterProps = false;
        continue;
      case "space":
        for (let i = 0; i < token.length; i++) {
          if (token[i] !== "\t") continue;
          if (plain !== undefined) {
            if (plain.broke && column(at + i) < plain.indent) {
              return held(
                libyamlError(markOf, "found a tab character that violates indentation", at + i, [
                  "while scanning a plain scalar",
                  plain.start,
                ]),
              );
            }
          } else if (flow === 0 && simpleKeyAllowed) {
            return held(
              libyamlError(markOf, "found character that cannot start any token", at + i, [
                "while scanning for the next token",
                at + i,
              ]),
            );
          }
        }
        continue;
      case "comment":
        if (plain?.broke === true) simpleKeyAllowed = true;
        plain = undefined;
        continue;
      default:
        break;
    }
    if (type === "scalar" && blockHeader !== undefined) {
      blockContent = true;
      continue;
    }
    // A token: any plain scalar before it has ended.
    if (plain !== undefined) {
      simpleKeyAllowed = plain.broke;
      plain = undefined;
    }
    if (type !== "scalar" && flow === 0) {
      const open = indent;
      unroll(column(at));
      const boundary = type === "doc-start" || type === "doc-end" || type === "directive-line";
      if (
        !boundary &&
        ((open >= 0 && indent === -1) || (flowRootClosed && type !== "map-value-ind"))
      ) {
        return { offset: at, error: "second document" };
      }
      flowRootClosed = false;
    }
    const prop = type === "anchor" || type === "tag";
    const nodeToken =
      prop ||
      type === null ||
      type === "alias" ||
      type === "single-quoted-scalar" ||
      type === "double-quoted-scalar" ||
      type === "block-scalar-header" ||
      type === "flow-seq-start" ||
      type === "flow-map-start";
    if (nodeToken && !afterProps) nodeStart = at;
    afterProps = prop;
    // libyaml's `save_simple_key` and `remove_simple_key`.
    if (nodeToken && type !== "block-scalar-header" && simpleKeyAllowed) keys[flow] = at;
    if (
      type === "map-value-ind" ||
      type === "comma" ||
      type === "seq-item-ind" ||
      type === "explicit-key-ind" ||
      type === "doc-start" ||
      type === "doc-end" ||
      type === "directive-line"
    ) {
      keys[flow] = undefined;
    }
    if (type === "flow-seq-start" || type === "flow-map-start") keys.push(undefined);
    if ((type === "flow-seq-end" || type === "flow-map-end") && keys.length > 1) keys.pop();
    if (type === "anchor" || type === "alias") {
      let n = 1;
      while (n < token.length && isAnchorChar(token[n])) n++;
      if (n === 1 || !isAnchorEnd(text[at + n])) {
        return held(
          libyamlError(markOf, "did not find expected alphabetic or numeric character", at + n, [
            type === "anchor" ? "while scanning an anchor" : "while scanning an alias",
            at,
          ]),
        );
      }
    }
    if (type === "double-quoted-scalar") {
      // libyaml refuses an escape of a surrogate or past U+10FFFF; the `yaml` package takes it.
      for (const m of token.matchAll(/\\(?:\\|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|[\s\S])/g)) {
        const hex = m[1] ?? m[2];
        if (hex === undefined) continue;
        const cp = Number.parseInt(hex, 16);
        if ((cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) {
          return held(
            libyamlError(
              markOf,
              "found invalid Unicode character escape code",
              at + (m.index ?? 0) + 2,
              ["while parsing a quoted scalar", at],
            ),
          );
        }
      }
    }
    switch (type) {
      case "scalar":
        plainNext = true;
        continue;
      case null:
        if (plainNext && flow === 0) plain = { indent: indent + 1, start: at, broke: false };
        simpleKeyAllowed = false;
        break;
      case "block-scalar-header": {
        const increment = Number(/[1-9]/.exec(token)?.[0] ?? 0);
        blockHeader = {
          at,
          indent: increment === 0 ? 0 : indent >= 0 ? indent + increment : increment,
        };
        simpleKeyAllowed = false;
        break;
      }
      case "seq-item-ind":
        roll(column(at));
        if (flow === 0) simpleKeyAllowed = true;
        break;
      case "explicit-key-ind":
        roll(column(at));
        simpleKeyAllowed = flow === 0;
        break;
      case "map-value-ind":
        if (lineHasToken || flow > 0) {
          simpleKeyAllowed = false;
          if (nodeStart !== undefined) roll(column(nodeStart));
        } else {
          roll(column(at));
          simpleKeyAllowed = true;
        }
        break;
      case "flow-seq-start":
      case "flow-map-start":
        flow += 1;
        simpleKeyAllowed = true;
        break;
      case "comma":
        simpleKeyAllowed = true;
        break;
      case "flow-seq-end":
      case "flow-map-end":
        flow = Math.max(0, flow - 1);
        flowRootClosed = flow === 0 && indent === -1;
        simpleKeyAllowed = false;
        break;
      case "doc-start":
        unroll(-1);
        started = true;
        simpleKeyAllowed = false;
        versionSeen = false;
        tagHandles.clear();
        break;
      case "doc-end":
        unroll(-1);
        // libyaml skips extra `...` only after a first document.
        if (!started && !node) {
          return held(
            libyamlError(markOf, "did not find expected node content", at, [
              "while parsing a block node",
              at,
            ]),
          );
        }
        started = true;
        simpleKeyAllowed = false;
        break;
      case "directive-line": {
        // libyaml reads one at a line's start as the start of the next document.
        if (started || node) return { offset: at, error: "second document" };
        unroll(-1);
        const name = /^%([^\s]*)/.exec(token)?.[1] ?? "";
        if (name !== "YAML" && name !== "TAG") {
          return held(
            libyamlError(markOf, "found unknown directive name", at + 1 + name.length, [
              "while scanning a directive",
              at,
            ]),
          );
        }
        // libyaml's parser takes YAML 1.1 and 1.2, and each directive once.
        if (name === "YAML") {
          if (versionSeen) return held(libyamlError(markOf, "found duplicate %YAML directive", at));
          const version = /^%YAML[ \t]+([0-9]+)\.([0-9]+)/.exec(token);
          const minor = Number(version?.[2]);
          if (version !== null && (Number(version[1]) !== 1 || (minor !== 1 && minor !== 2))) {
            return held(libyamlError(markOf, "found incompatible YAML document", at));
          }
          versionSeen = true;
        } else {
          const handle = /^%TAG[ \t]+(\S+)/.exec(token)?.[1];
          if (handle !== undefined) {
            if (tagHandles.has(handle)) {
              return held(libyamlError(markOf, "found duplicate %TAG directive", at));
            }
            tagHandles.add(handle);
          }
        }
        simpleKeyAllowed = false;
        break;
      }
      default:
        simpleKeyAllowed = false;
    }
    plainNext = false;
    if (type !== "directive-line" && type !== "doc-start") node = true;
    lineHasToken = true;
    lastEnd = at + token.length;
  }
  return undefined;
};

/**
 * The text with each line inside a flow collection or a quoted scalar indented past the line it
 * began on, and the way back to the original offsets. libyaml reads those lines at any
 * indentation; the `yaml` package wants them indented, as the YAML spec does. Their leading
 * spaces are no part of any value, so adding some changes none.
 */
const indentContinuations = (text: string): Spaced => {
  const inserts: Array<readonly [at: number, count: number]> = [];
  let out = "";
  let flow = 0;
  let quote: string | undefined;
  let startIndent = 0;
  let lineIndent = 0;
  let blockScalar: number | undefined;
  let i = 0;
  const isBlank = (c: string | undefined) => c === " " || c === "\t";
  /**
   * In block context, whether a token starts at `at`: first on its line, or after `:`, `-` or `?`
   * and a blank, an anchor or tag between them.
   */
  const blockTokenStart = (at: number): boolean => {
    let j = at - 1;
    if (j >= 0 && !isBlank(text[j]) && text[j] !== "\n") return false;
    for (;;) {
      while (j >= 0 && isBlank(text[j])) j--;
      let k = j;
      while (k >= 0 && !isBlank(text[k]) && text[k] !== "\n") k--;
      if (k === j || (text[k + 1] !== "&" && text[k + 1] !== "!")) break;
      j = k;
    }
    const c = text[j];
    return j < 0 || c === "\n" || c === ":" || c === "-" || c === "?";
  };
  const flowTokenStart = (at: number): boolean => {
    let j = at - 1;
    while (j >= 0 && isBlank(text[j])) j--;
    const c = text[j];
    return j < 0 || c === "\n" || c === "[" || c === "{" || c === "," || c === ":";
  };
  while (i < text.length) {
    if (i === 0 || text[i - 1] === "\n") {
      let end = i;
      while (text[end] === " ") end++;
      const indent = end - i;
      const blank = text[end] === undefined || text[end] === "\n" || text[end] === "\r";
      const lineEnd = text.indexOf("\n", i);
      const nextLine = lineEnd < 0 ? text.length : lineEnd + 1;
      if (blockScalar !== undefined && (blank || indent > blockScalar)) {
        out += text.slice(i, nextLine);
        i = nextLine;
        continue;
      }
      blockScalar = undefined;
      const marker =
        (text.startsWith("---", i) || text.startsWith("...", i)) &&
        (text[i + 3] === undefined || isBlank(text[i + 3]) || text[i + 3] === "\n");
      if ((flow > 0 || quote !== undefined) && !blank && !marker && indent <= startIndent) {
        const count = startIndent + 1 - indent;
        inserts.push([out.length, count]);
        out += " ".repeat(count);
      }
      if (flow === 0 && quote === undefined) lineIndent = indent;
    }
    const c = text[i] ?? "";
    if (quote === "'") {
      if (c === "'" && text[i + 1] === "'") {
        out += "''";
        i += 2;
        continue;
      }
      if (c === "'") quote = undefined;
    } else if (quote === '"') {
      if (c === "\\" && text[i + 1] !== "\n" && text[i + 1] !== undefined) {
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '"') quote = undefined;
    } else if (c === "#" && (i === 0 || isBlank(text[i - 1]) || text[i - 1] === "\n")) {
      const lineEnd = text.indexOf("\n", i);
      const end = lineEnd < 0 ? text.length : lineEnd;
      out += text.slice(i, end);
      i = end;
      continue;
    } else if (flow === 0) {
      if (blockTokenStart(i)) {
        if (c === "'" || c === '"') {
          quote = c;
          startIndent = lineIndent;
        } else if (c === "[" || c === "{") {
          flow = 1;
          startIndent = lineIndent;
        } else if (c === "|" || c === ">") {
          blockScalar = lineIndent;
        }
      }
    } else if (c === "[" || c === "{") {
      flow += 1;
    } else if (c === "]" || c === "}") {
      flow -= 1;
    } else if ((c === "'" || c === '"') && flowTokenStart(i)) {
      quote = c;
    }
    out += c;
    i += 1;
  }
  return { text: out, original: backFrom(inserts) };
};

const YAML_OPTIONS = {
  merge: false,
  uniqueKeys: false,
  prettyErrors: false,
  keepSourceTokens: false,
} as const;

/**
 * Where libyaml's events stop at the `yaml` package's syntax error. A block mapping where libyaml
 * allows no key (`a: b: c`, `--- a: b`) is to libyaml its first key, a plain value, and the error
 * the `:` after it: `keyOnly` is where that mapping starts.
 */
const syntaxStop = (
  text: string,
  syntax: {
    readonly code: string;
    readonly message: string;
    readonly pos: readonly [number, number];
  },
  error: YamlError,
): { readonly at: number; readonly error: YamlError; readonly keyOnly: number | undefined } => {
  const at = syntax.pos[0];
  const keyOnly =
    syntax.code === "BLOCK_AS_IMPLICIT_KEY" ||
    (syntax.code === "MISSING_CHAR" &&
      syntax.message.startsWith("Block collection cannot start on same line")) ||
    (syntax.code === "TAB_AS_INDENT" && text.slice(at - 3, at) === "---");
  if (!keyOnly) return { at, error, keyOnly: undefined };
  const colon = lexed(text).find((t) => t.type === "map-value-ind" && t.at >= at);
  return colon === undefined
    ? { at, error, keyOnly: undefined }
    : { at: colon.at, error, keyOnly: at };
};

/** `serde_yaml::from_str::<Option<RepoConfig>>`. */
const readRepoConfig = (file: string): RepoConfig | undefined => {
  // A leading byte order mark is no part of the file. serde_yaml reads it as a column of the first
  // line, and a file of more lines as two documents: a bug left in the Rust.
  const original = file.startsWith("\ufeff") ? file.slice(1) : file;
  const control = controlCharAt(original);
  if (control !== undefined) {
    throw new YamlError("other", `control characters are not allowed at position ${control}`);
  }
  const named = libyamlSpacing(libyamlBreaks(original));
  let text = named.text;
  let toOriginal = named.original;
  let parsed = parseAllDocuments(text, YAML_OPTIONS);
  const failed = (p: typeof parsed) => !Array.isArray(p) || p.some((d) => d.errors.length > 0);
  if (failed(parsed)) {
    const indented = indentContinuations(named.text);
    const again = parseAllDocuments(indented.text, YAML_OPTIONS);
    if (indented.text !== named.text && !failed(again)) {
      text = indented.text;
      toOriginal = (offset) => named.original(indented.original(offset));
      parsed = again;
    }
  }
  const markOf = (offset: number) => markAt(original, toOriginal(offset));
  const scan = libyamlScanError(text, markOf);
  // libyaml ends the first document where its root node does.
  const second = scan?.error === "second document";
  if (second) parsed = parseAllDocuments(text.slice(0, scan.offset), YAML_OPTIONS);
  // After the first document, libyaml skips a `...` that ends no document of its own.
  const docs = (Array.isArray(parsed) ? parsed : []).filter(
    (d, i) =>
      i === 0 ||
      d.directives.docStart === true ||
      !(isScalar(d.contents) && d.contents.source === "" && d.contents.tag === undefined),
  );
  const first = docs[0];
  const syntax = first?.errors[0];
  // The first syntax error, libyaml's or the `yaml` package's.
  const stop =
    scan !== undefined &&
    scan.error !== "second document" &&
    (syntax === undefined || scan.start <= syntax.pos[0])
      ? { at: scan.events, error: scan.error, keyOnly: undefined }
      : syntax !== undefined
        ? syntaxStop(text, syntax, new YamlError("other", syntax.message, markOf(syntax.pos[0])))
        : undefined;
  if (first === undefined) {
    if (stop !== undefined) throw stop.error;
    return undefined;
  }
  // serde_yaml reads the events before a syntax error, and fails with it only where they end.
  const { root, events } = toNodes(first, text, markOf, stop);
  const ctx: Ctx = {
    path: ".",
    depth: 128,
    tagged: false,
    jumps: { count: 0, limit: events * 100 },
  };
  const config = deOption(root, ctx, deRepoConfig);
  if (stop !== undefined) throw stop.error;
  if (second || docs.length > 1) {
    throw new YamlError(
      "other",
      "deserializing from YAML containing more than one document is not supported",
    );
  }
  return config;
};

// ---------------------------------------------------------------------------------------------
// Writing: `serde_yaml::to_string` through libyaml's emitter, at its settings there: unicode
// written as is, indent 2, no line width.

/**
 * A value to write. A string's `style` is what serde_yaml asks of libyaml: `any` lets libyaml
 * choose, `single` quotes what would read back as another type, `literal` takes a multi-line
 * string.
 */
type Out =
  | {
      readonly kind: "scalar";
      readonly value: string;
      readonly style: "any" | "plain" | "single" | "literal";
    }
  | { readonly kind: "seq"; readonly items: ReadonlyArray<Out> }
  | { readonly kind: "map"; readonly entries: ReadonlyArray<readonly [string, Out]> };

const plain = (value: string): Out => ({ kind: "scalar", value, style: "plain" });
const outSeq = (items: ReadonlyArray<Out>): Out => ({ kind: "seq", items });
const outMap = (entries: ReadonlyArray<readonly [string, Out]>): Out => ({ kind: "map", entries });

/** serde_yaml's `serialize_str`: the style that reads back as this string. */
const str = (value: string): Out => {
  if (value.includes("\n")) return { kind: "scalar", value, style: "literal" };
  const v = visitUntagged(value);
  const style = v.t === "str" ? (digitsButNotNumber(value) ? "single" : "any") : "single";
  return { kind: "scalar", value, style };
};

const barOut = (bar: Bar): Out => {
  switch (bar.kind) {
    case "from":
      return plain(String(bar.percent));
    case "always":
      return str("always_ask");
  }
};

/** `ReviewOverrides` as serde writes it: unset fields and empty bars left out. */
const reviewOut = (r: ReviewOverrides): Out => {
  const entries: Array<readonly [string, Out]> = [];
  if (Option.isSome(r.enabled)) entries.push(["enabled", plain(String(r.enabled.value))]);
  const bars: Array<readonly [string, Out]> = [];
  for (const k of KIND_ALL) {
    const bar = r.bars[k];
    if (bar !== undefined) bars.push([k, barOut(bar)]);
  }
  if (bars.length > 0) entries.push(["bars", outMap(bars)]);
  if (Option.isSome(r.require_resolved)) {
    entries.push(["require_resolved", plain(String(r.require_resolved.value))]);
  }
  if (Option.isSome(r.depth)) entries.push(["depth", str(r.depth.value)]);
  return outMap(entries);
};

const isBreak = (c: string): boolean =>
  c === "\r" || c === "\n" || c === "\u0085" || c === " " || c === " ";
const isBlankz = (c: string | undefined): boolean =>
  c === undefined || c === " " || c === "\t" || c === "\0" || isBreak(c);

/** libyaml's `IS_PRINTABLE`. */
const isPrintable = (c: string): boolean => {
  const cp = c.codePointAt(0) ?? 0;
  return (
    cp === 0x0a ||
    (cp >= 0x20 && cp <= 0x7e) ||
    (cp >= 0xa0 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd && cp !== 0xfeff) ||
    cp >= 0x10000
  );
};

interface Analysis {
  readonly multiline: boolean;
  readonly blockPlainAllowed: boolean;
  readonly singleQuotedAllowed: boolean;
  readonly blockAllowed: boolean;
}

/** libyaml's `yaml_emitter_analyze_scalar`, in block context. */
const analyze = (value: string): Analysis => {
  const chars = [...value];
  if (chars.length === 0) {
    return {
      multiline: false,
      blockPlainAllowed: true,
      singleQuotedAllowed: true,
      blockAllowed: false,
    };
  }
  let blockIndicators = value.startsWith("---") || value.startsWith("...");
  let lineBreaks = false;
  let special = false;
  let leadingSpace = false;
  let leadingBreak = false;
  let trailingSpace = false;
  let trailingBreak = false;
  let breakSpace = false;
  let spaceBreak = false;
  let precededByWhitespace = true;
  let previousSpace = false;
  let previousBreak = false;
  chars.forEach((c, i) => {
    const followedByWhitespace = isBlankz(chars[i + 1]);
    if (i === 0) {
      if ("#,[]{}&*!|>'\"%@`".includes(c)) blockIndicators = true;
      if ((c === "?" || c === ":") && followedByWhitespace) blockIndicators = true;
      if (c === "-" && followedByWhitespace) blockIndicators = true;
    } else {
      if (c === ":" && followedByWhitespace) blockIndicators = true;
      if (c === "#" && precededByWhitespace) blockIndicators = true;
    }
    if (!isPrintable(c)) special = true;
    if (isBreak(c)) lineBreaks = true;
    const last = i === chars.length - 1;
    if (c === " ") {
      if (i === 0) leadingSpace = true;
      if (last) trailingSpace = true;
      if (previousBreak) breakSpace = true;
      previousSpace = true;
      previousBreak = false;
    } else if (isBreak(c)) {
      if (i === 0) leadingBreak = true;
      if (last) trailingBreak = true;
      if (previousSpace) spaceBreak = true;
      previousSpace = false;
      previousBreak = true;
    } else {
      previousSpace = false;
      previousBreak = false;
    }
    precededByWhitespace = isBlankz(c);
  });
  const notPlain =
    leadingSpace ||
    leadingBreak ||
    trailingSpace ||
    trailingBreak ||
    breakSpace ||
    spaceBreak ||
    special ||
    lineBreaks ||
    blockIndicators;
  return {
    multiline: lineBreaks,
    blockPlainAllowed: !notPlain,
    singleQuotedAllowed: !(breakSpace || spaceBreak || special),
    blockAllowed: !(trailingSpace || spaceBreak || special),
  };
};

const ESCAPES: Record<number, string> = {
  0: "0",
  7: "a",
  8: "b",
  9: "t",
  10: "n",
  11: "v",
  12: "f",
  13: "r",
  27: "e",
  34: '"',
  92: "\\",
  133: "N",
  160: "_",
  8232: "L",
  8233: "P",
};

/** libyaml's emitter, for the block mappings, sequences and scalars `toYaml` writes. */
const emit = (root: Out): string => {
  let out = "";
  let column = 0;
  let whitespace = true;
  let indention = true;
  let indent = -1;
  const indents: Array<number> = [];
  const flowLevel = 0;

  const put = (c: string) => {
    out += c;
    column += 1;
  };
  const putBreak = () => {
    out += "\n";
    column = 0;
  };
  const writeBreak = (c: string) => {
    if (c === "\n") putBreak();
    else {
      out += c;
      column = 0;
    }
  };
  const writeIndent = () => {
    const at = Math.max(indent, 0);
    if (!indention || column > at || (column === at && !whitespace)) putBreak();
    while (column < at) put(" ");
    whitespace = true;
    indention = true;
  };
  const writeIndicator = (ind: string, needWs: boolean, isWs: boolean, isIndention: boolean) => {
    if (needWs && !whitespace) put(" ");
    for (const c of ind) put(c);
    whitespace = isWs;
    indention = indention && isIndention;
  };
  const increaseIndent = (flow: boolean, indentless: boolean) => {
    indents.push(indent);
    if (indent < 0) indent = flow ? 2 : 0;
    else if (!indentless) indent += 2;
  };
  const popIndent = () => {
    indent = indents.pop() ?? -1;
  };

  const writePlain = (value: string) => {
    if (!whitespace && (value.length !== 0 || flowLevel !== 0)) put(" ");
    let breaks = false;
    for (const c of value) {
      if (c === " ") {
        put(c);
      } else if (isBreak(c)) {
        if (!breaks && c === "\n") putBreak();
        writeBreak(c);
        indention = true;
        breaks = true;
      } else {
        if (breaks) writeIndent();
        put(c);
        indention = false;
        breaks = false;
      }
    }
    whitespace = false;
    indention = false;
  };
  const writeSingle = (value: string) => {
    writeIndicator("'", true, false, false);
    let breaks = false;
    for (const c of value) {
      if (c === " ") {
        put(c);
      } else if (isBreak(c)) {
        if (!breaks && c === "\n") putBreak();
        writeBreak(c);
        indention = true;
        breaks = true;
      } else {
        if (breaks) writeIndent();
        if (c === "'") put("'");
        put(c);
        indention = false;
        breaks = false;
      }
    }
    if (breaks) writeIndent();
    writeIndicator("'", false, false, false);
    whitespace = false;
    indention = false;
  };
  const writeDouble = (value: string) => {
    writeIndicator('"', true, false, false);
    for (const c of value) {
      const cp = c.codePointAt(0) ?? 0;
      if (!isPrintable(c) || cp === 0xfeff || isBreak(c) || c === '"' || c === "\\") {
        put("\\");
        const named = ESCAPES[cp];
        if (named !== undefined) put(named);
        else {
          const [mark, width] = cp <= 0xff ? ["x", 2] : cp <= 0xffff ? ["u", 4] : ["U", 8];
          put(mark);
          for (const d of cp.toString(16).toUpperCase().padStart(width, "0")) put(d);
        }
      } else {
        put(c);
      }
    }
    writeIndicator('"', false, false, false);
    whitespace = false;
    indention = false;
  };
  const writeLiteral = (value: string) => {
    writeIndicator("|", true, false, false);
    const chars = [...value];
    const first = chars[0];
    if (first !== undefined && (first === " " || isBreak(first))) {
      writeIndicator("2", false, false, false);
    }
    const last = chars[chars.length - 1];
    let chomp: string | undefined;
    if (last === undefined || !isBreak(last)) chomp = "-";
    else if (chars.length === 1 || isBreak(chars[chars.length - 2] ?? "")) chomp = "+";
    if (chomp !== undefined) writeIndicator(chomp, false, false, false);
    putBreak();
    indention = true;
    whitespace = true;
    let breaks = true;
    for (const c of chars) {
      if (isBreak(c)) {
        writeBreak(c);
        indention = true;
        breaks = true;
      } else {
        if (breaks) writeIndent();
        put(c);
        indention = false;
        breaks = false;
      }
    }
  };

  const emitScalar = (
    value: string,
    requested: "any" | "plain" | "single" | "literal",
    simpleKey: boolean,
  ) => {
    const a = analyze(value);
    let style: "plain" | "single" | "double" | "literal" =
      requested === "any" ? "plain" : requested;
    if (simpleKey && a.multiline) style = "double";
    if (style === "plain") {
      if (!a.blockPlainAllowed) style = "single";
      if (value.length === 0 && simpleKey) style = "single";
    }
    if (style === "single" && !a.singleQuotedAllowed) style = "double";
    if (style === "literal" && (!a.blockAllowed || simpleKey)) style = "double";
    increaseIndent(true, false);
    switch (style) {
      case "plain":
        writePlain(value);
        break;
      case "single":
        writeSingle(value);
        break;
      case "double":
        writeDouble(value);
        break;
      case "literal":
        writeLiteral(value);
        break;
    }
    popIndent();
  };

  const emitNode = (node: Out, mapping: boolean, simpleKey: boolean) => {
    switch (node.kind) {
      case "scalar":
        emitScalar(node.value, node.style, simpleKey);
        return;
      case "seq":
        if (node.items.length === 0) {
          writeIndicator("[", true, true, false);
          increaseIndent(true, false);
          popIndent();
          writeIndicator("]", false, false, false);
          return;
        }
        increaseIndent(false, mapping && !indention);
        for (const item of node.items) {
          writeIndent();
          writeIndicator("-", true, false, true);
          emitNode(item, false, false);
        }
        popIndent();
        return;
      case "map":
        if (node.entries.length === 0) {
          writeIndicator("{", true, true, false);
          increaseIndent(true, false);
          popIndent();
          writeIndicator("}", false, false, false);
          return;
        }
        increaseIndent(false, false);
        for (const [key, value] of node.entries) {
          writeIndent();
          emitScalar(key, "any", true);
          writeIndicator(":", false, false, false);
          emitNode(value, true, false);
        }
        popIndent();
        return;
    }
  };

  emitNode(root, false, false);
  // The implicit document end. `to_string` emits no stream end, so no `...` follows even a
  // block scalar that keeps its final line breaks.
  writeIndent();
  return out;
};
