import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as C from "../src/repoConfig.ts";
import { NO_OVERRIDES } from "../src/reviewSettings.ts";
import type { SpendTask } from "../src/spend.ts";

const ok = <A>(r: Result.Result<A, string>): A => {
  if (Result.isFailure(r)) throw new Error(r.failure);
  return r.success;
};
const err = <A>(r: Result.Result<A, string>): string => {
  if (Result.isSuccess(r)) throw new Error(`expected an error, got ${JSON.stringify(r.success)}`);
  return r.failure;
};

const defaults = (): C.RepoSettings => ({
  label: C.DEFAULT_LABEL,
  batch_size: 8,
  agent: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "medium",
    overrides: C.NO_MODEL_OVERRIDES,
  },
  verify: [],
  fix_ci: C.FIX_CI_DEFAULT,
  branches: [],
  review: NO_OVERRIDES,
});

/** Defaults a workspace chose: a label, a batch, a model and a model for reviews of its own. */
const workspace = (): C.RepoSettings =>
  C.workspaceOver(
    {
      label: "queue",
      batch_size: 3,
      agent: {
        provider: "openai",
        model: "gpt-6.1-sol",
        effort: "high",
        overrides: {
          ...C.NO_MODEL_OVERRIDES,
          review: Option.some({ provider: "anthropic", model: "claude-fable-5-1" }),
        },
      },
      fix_ci: { enabled: false, attempts: 4 },
    },
    defaults(),
  );

const fromFile = (yaml: string | undefined, d: C.RepoSettings) => C.fromFile(yaml, d);
const model = (s: C.RepoSettings, task: SpendTask) => C.agentModel(s.agent, task);

describe("repoConfig", () => {
  it("theDefaultBranchQueuesAndTheListedOnesDo", () => {
    const s = ok(fromFile("version: 1\nbranches: [release]\n", defaults()));
    expect(C.queues(s, "main", "main")).toBe(true);
    expect(C.queues(s, "release", "main")).toBe(true);
    expect(C.queues(s, "feat/a", "main")).toBe(false);
    expect(C.queues(defaults(), "release", "main")).toBe(false);
  });

  it("anotherProviderNamesItsModel", () => {
    const s = ok(
      fromFile(
        `version: 1
agent: { provider: openai, model: gpt-6.1-sol }
`,
        defaults(),
      ),
    );
    expect(s.agent.provider).toBe("openai");
    expect(s.agent.model).toBe("gpt-6.1-sol");
    expect(s.agent.effort).toBe("medium");

    const e = err(
      fromFile(
        `version: 1
agent: { provider: openai }
`,
        defaults(),
      ),
    );
    expect(e).toContain("set the OpenAI model");
  });

  it("eachTaskRunsTheDefaultModelUnlessItOverridesIt", () => {
    let s = ok(
      fromFile(
        `version: 1
agent:
  model: claude-sonnet-5-5
  overrides:
    rebase: { provider: openai, model: gpt-6.1-sol }
    review: { model: claude-fable-5-1 }
`,
        defaults(),
      ),
    );
    expect(model(s, "rebase")).toEqual(["openai", "gpt-6.1-sol"]);
    expect(model(s, "fix")).toEqual(["anthropic", "claude-sonnet-5-5"]);
    expect(model(s, "review")).toEqual(["anthropic", "claude-fable-5-1"]);

    // A file from before overrides, under the old name, runs every task on its model.
    s = ok(
      fromFile("version: 1\nresolver: { provider: openai, model: gpt-6.1-sol }\n", defaults()),
    );
    expect(C.modelOverridesIsEmpty(s.agent.overrides)).toBe(true);
    for (const task of ["rebase", "fix", "review"] as const) {
      expect(model(s, task)).toEqual(["openai", "gpt-6.1-sol"]);
    }

    // The default provider, without a model, is no override.
    s = ok(
      fromFile("version: 1\nagent: { overrides: { fix: { provider: anthropic } } }\n", defaults()),
    );
    expect(C.modelOverridesIsEmpty(s.agent.overrides)).toBe(true);

    const e = err(
      fromFile("version: 1\nagent: { overrides: { fix: { provider: openai } } }\n", defaults()),
    );
    expect(e).toContain("agent.overrides.fix.model: set the OpenAI model");
  });

  it("noFileIsTheDefaults", () => {
    expect(ok(fromFile(undefined, defaults()))).toEqual(defaults());
  });

  it("theFileOverridesWhatItSets", () => {
    const s = ok(
      fromFile(
        "version: 1\nbatch_size: 2\nagent:\n  effort: high\nverify: [cargo check]\n",
        defaults(),
      ),
    );
    expect(s.batch_size).toBe(2);
    expect(s.agent.effort).toBe("high");
    expect(s.agent.model).toBe("claude-opus-5-5");
    expect(s.label).toBe(C.DEFAULT_LABEL);
    expect(s.verify).toEqual(["cargo check"]);
    expect(s.fix_ci).toEqual(defaults().fix_ci);
  });

  it("fixCiIsOnUnlessTheFileTurnsItOff", () => {
    let s = ok(fromFile("version: 1\nfix_ci:\n  enabled: false\n", defaults()));
    expect(C.fixCiAllowed(s.fix_ci)).toBe(0);
    expect(s.fix_ci.attempts).toBe(3);
    s = ok(fromFile("version: 1\nfix_ci: { attempts: 2 }\n", defaults()));
    expect(C.fixCiAllowed(s.fix_ci)).toBe(2);
  });

  it("aWrittenFileReadsBackTheSame", () => {
    const s: C.RepoSettings = {
      ...defaults(),
      label: "queue",
      verify: ["cargo check", "pnpm test -- --run"],
      fix_ci: { ...defaults().fix_ci, enabled: false },
      agent: {
        ...defaults().agent,
        provider: "openai",
        model: "gpt-6.1-sol",
        overrides: {
          rebase: Option.none(),
          fix: Option.some({ provider: "openai", model: "gpt-6-luna" }),
          review: Option.some({ provider: "anthropic", model: "claude-fable-5-1" }),
        },
      },
      branches: ["release", "release/2026-10"],
      review: {
        enabled: Option.some(true),
        bars: { security: { kind: "always" } },
        require_resolved: Option.some(false),
        depth: Option.some("deep"),
      },
    };
    expect(ok(fromFile(C.toYaml(s, defaults()), defaults()))).toEqual(s);
  });

  it("anEmptyFileInheritsEverything", () => {
    for (const yaml of ["", "\n", "# Follows the workspace.\n", "---\n", "version: 1\n"]) {
      expect(ok(fromFile(yaml, defaults())), JSON.stringify(yaml)).toEqual(defaults());
    }
    expect(C.writtenIn(defaults(), "", defaults())).toBe(true);
    expect(C.writtenIn(defaults(), "# Why.\n", defaults())).toBe(true);
  });

  it("aRepoFollowsTheWorkspaceInWhatItsFileLeavesOut", () => {
    const s = ok(fromFile("batch_size: 2\n", workspace()));
    expect(s.batch_size).toBe(2);
    expect(s.label).toBe("queue");
    expect(s.agent).toEqual(workspace().agent);
    expect(C.fixCiAllowed(s.fix_ci)).toBe(0);
  });

  it("aSettingSpelledOutStaysPutWhenTheWorkspaceMoves", () => {
    const d = workspace();
    const file = `batch_size: ${d.batch_size}\n`;
    let s = ok(fromFile(file, d));
    expect(C.writtenIn(s, file, d), "equal, but not following").toBe(false);
    expect(C.writtenIn(s, C.toYaml(s, d), d)).toBe(true);

    const moved = { ...d, batch_size: d.batch_size + 1 };
    s = ok(fromFile(file, moved));
    expect(s.batch_size).toBe(d.batch_size);
  });

  it("aTaskTheFileNamesIsItsOwnAndMayBeTheDefault", () => {
    for (const task of ["{}", "{ provider: openai }"]) {
      const yaml = `agent: { overrides: { review: ${task} } }\n`;
      const s = ok(fromFile(yaml, workspace()));
      expect(C.modelOverridesIsEmpty(s.agent.overrides), yaml).toBe(true);
    }
    const s = ok(fromFile("agent: { overrides: { review: {} } }\n", workspace()));
    expect(model(s, "review")).toEqual(["openai", "gpt-6.1-sol"]);
  });

  it("aFileSaysOnlyWhatDiffersFromTheWorkspace", () => {
    const d = workspace();
    let yaml = C.toYaml(d, d);
    expect(yaml.split("\n").slice(1, -1), yaml).toEqual(["version: 1"]);

    let s: C.RepoSettings = {
      ...workspace(),
      batch_size: 9,
      fix_ci: { ...d.fix_ci, enabled: true },
      agent: {
        ...d.agent,
        model: "gpt-6-luna",
        overrides: {
          ...d.agent.overrides,
          review: Option.none(),
          fix: Option.some({ provider: "anthropic", model: "claude-haiku-5-5" }),
        },
      },
    };
    yaml = C.toYaml(s, d);
    expect(ok(fromFile(yaml, d)), yaml).toEqual(s);
    for (const inherited of ["label", "effort", "attempts", "verify"]) {
      expect(yaml, yaml).not.toContain(inherited);
    }

    // A repo that names a model keeps it, and its opt-out, when the workspace's provider changes.
    s = {
      ...d,
      agent: {
        ...d.agent,
        model: "gpt-6-luna",
        overrides: { ...d.agent.overrides, review: Option.none() },
      },
    };
    yaml = C.toYaml(s, d);
    const moved: C.RepoSettings = {
      ...d,
      agent: { ...d.agent, provider: "anthropic", model: "claude-opus-5-5" },
    };
    let read = ok(fromFile(yaml, moved));
    expect(model(read, "review"), yaml).toEqual(["openai", "gpt-6-luna"]);

    // An opt-out alone follows the workspace's provider wherever it goes.
    s = { ...d, agent: { ...d.agent, overrides: { ...d.agent.overrides, review: Option.none() } } };
    read = ok(fromFile(C.toYaml(s, d), moved));
    expect(model(read, "review")).toEqual(["anthropic", "claude-opus-5-5"]);

    // Another provider than the workspace's says its model, even a model of the same name.
    s = { ...d, agent: { ...d.agent, provider: "anthropic" } };
    expect(ok(fromFile(C.toYaml(s, d), d))).toEqual(s);
  });

  it("aFileFromBeforeTheRenameIsNotWrittenAsMergeloopWritesItNow", () => {
    const old =
      "# Mergepatrol reads this file from the default branch. The dashboard opens a PR to change it.\nversion: 1\nlabel: mergepatrol\nbatch_size: 8\nresolver:\n  model: claude-opus-5-5\n  effort: medium\nverify: []\n";
    const at: C.ConfigPath = "legacy";
    const d = C.configPathInherit(at, defaults());
    const settings = ok(C.fromFileAt(at, old, defaults()));
    expect(C.writtenIn(settings, old, d)).toBe(false);
    // Rewriting it keeps what it means, and there is nothing left to do after.
    const fresh = C.toYaml(settings, d);
    expect(ok(C.fromFileAt(at, fresh, defaults()))).toEqual(settings);
    expect(C.writtenIn(settings, fresh, d)).toBe(true);
    expect(fresh, fresh).not.toContain("label");
  });

  it("aFileAtTheOldPathKeepsTheOldDefaultLabel", () => {
    const empty = "version: 1\n";
    const label = (at: C.ConfigPath, d: C.RepoSettings) => ok(C.fromFileAt(at, empty, d)).label;
    expect(label("current", defaults())).toBe("mergeloop");
    expect(label("legacy", defaults())).toBe("mergepatrol");
    // A label the workspace names is every repo's.
    const named = { ...defaults(), label: "ship" };
    expect(label("legacy", named)).toBe("ship");
    const e = err(C.fromFileAt("legacy", "version: 2\n", named));
    expect(e.startsWith(".mergepatrol/mergepatrol.yml: ")).toBe(true);
  });

  it("commentsMakeNoFileOutOfDate", () => {
    const d = defaults();
    const settings = { ...defaults(), verify: ["cargo check"] };
    const written = C.toYaml(settings, d);
    const oldHeader = written.replace("MergeLoop", "Mergepatrol");
    expect(C.writtenIn(settings, oldHeader, d)).toBe(true);
    const commented = written.replaceAll("verify:", "# Why these run.\n\nverify:");
    expect(C.writtenIn(settings, commented, d)).toBe(true);
  });

  it("onlyACommentSomeoneWroteCountsAsLost", () => {
    const d = defaults();
    const settings = { ...defaults(), batch_size: 2, verify: ["cargo check"] };
    const written = C.toYaml(settings, d);
    expect(C.losesCommentsOf(settings, written, d)).toBe(false);
    expect(C.losesCommentsOf(settings, written.replace("MergeLoop", "Mergepatrol"), d)).toBe(false);
    expect(C.losesCommentsOf(settings, written.replaceAll("verify:", "# Why.\nverify:"), d)).toBe(
      true,
    );
    expect(
      C.losesCommentsOf(settings, written.replaceAll("batch_size: 2", "batch_size: 2 # Why."), d),
    ).toBe(true);
    // A `#` the rewrite keeps is no comment lost.
    const hash = { ...defaults(), verify: ["echo '#'"] };
    expect(C.losesCommentsOf(hash, C.toYaml(hash, d), d)).toBe(false);
  });

  it("badFilesAreErrors", () => {
    for (const yaml of [
      "version: 2\n",
      "- a list\n",
      "version: 1\nbatchsize: 2\n",
      "version: 1\nbatch_size: 0\n",
      "version: 1\nagent: { effort: extreme }\n",
      "version: 1\nagent: { provider: gemini, model: g }\n",
      "version: 1\nagent: { provider: openrouter, model: qwen/qwen3-coder }\n",
      "version: 1\nlabel: ''\n",
      "version: 1\nagent: { overrides: { resolve: { model: m } } }\n",
      "version: 1\nagent: { overrides: { fix: { provider: openrouter, model: m } } }\n",
      "version: 1\nagent: { overrides: { fix: { model: '' } } }\n",
      "version: 1\nagent: { overrides: { fix: { effort: high } } }\n",
      "version: 1\nresolver: { model: m }\nagent: { model: m }\n",
      "version: 1\nfix_ci: { attempts: 0 }\n",
      "version: 1\nfix_ci: { attempts: 6 }\n",
      "version: 1\nfix_ci: { retries: 1 }\n",
      "version: 1\nbranches: ['release/*']\n",
      "version: 1\nbranches: ['']\n",
      "version: 1\nbranches: release\n",
      "version: 1\nreview: { bars: { other: 30 } }\n",
      "version: 1\nreview: { level: high }\n",
      "{",
    ]) {
      expect(Result.isFailure(fromFile(yaml, defaults())), yaml).toBe(true);
    }
  });

  // Not in the Rust tests: what `serde_yaml` 0.9 does where a YAML library could differ. Every
  // expected value here is what the Rust gave for the same file.
  describe("readsYamlAsSerdeYamlDoes", () => {
    const P = ".mergeloop/mergeloop.yml: ";
    const read = (yaml: string) => fromFile(yaml, defaults());
    const errors = (yaml: string, message: string) =>
      expect(err(read(yaml)), yaml).toBe(P + message);

    it("aStringFieldTakesAnyScalarAsWritten", () => {
      for (const [yaml, label] of [
        ["label: 123\n", "123"],
        ["label: true\n", "true"],
        ["label: yes\n", "yes"],
        ["label: 1.5\n", "1.5"],
        ["label: 0x1F\n", "0x1F"],
        ["label: '123'\n", "123"],
        ["label: !!str 12\n", "12"],
        ["label:\tq\n", "q"],
        ['label: "\\u00e9"\n', "é"],
        ["verify: [1, true, ~]\n", undefined],
      ] as const) {
        const s = ok(read(yaml));
        if (label !== undefined) expect(s.label, yaml).toBe(label);
      }
      expect(ok(read("verify: [1, true, ~]\n")).verify).toEqual(["1", "true", "~"]);
      expect(ok(read("branches: [1.5, ~]\n")).branches).toEqual(["1.5", "~"]);
      expect(ok(read("agent: { model: 2 }\n")).agent.model).toBe("2");
    });

    it("nullAndEmptyLeaveASettingToTheWorkspace", () => {
      for (const yaml of [
        "label: ~\n",
        "label: null\n",
        "label:\n",
        "batch_size: ~\n",
        "verify: ~\n",
        "branches: ~\n",
        "review: ~\n",
        "review: {}\n",
        "version: ~\n",
        "fix_ci:\n",
        "fix_ci: { enabled: ~ }\n",
        "agent: { provider: ~ }\n",
        "agent: { overrides: { fix: ~ } }\n",
        "~\n",
        "null\n",
        "--- ~\n",
        "# c\n# d\n",
        "!!map {}\n",
      ]) {
        expect(ok(read(yaml)), yaml).toEqual(defaults());
      }
      // A struct field without `Option` takes no null.
      errors(
        "fix_ci: ~\n",
        "fix_ci: invalid type: unit value, expected struct FixCiConfig at line 1 column 9",
      );
      errors(
        "agent: ~\n",
        "agent: invalid type: unit value, expected struct AgentConfig at line 1 column 8",
      );
      errors(
        "agent: { overrides: ~ }\n",
        "agent.overrides: invalid type: unit value, expected struct ModelOverridesConfig at line 1 column 21",
      );
      errors(
        "review: { bars: ~ }\n",
        "review.bars: invalid type: unit value, expected a map at line 1 column 17",
      );
    });

    it("aBooleanIsOnlyTrueOrFalse", () => {
      expect(ok(read("fix_ci: { enabled: True }\n")).fix_ci.enabled).toBe(true);
      expect(ok(read("fix_ci: { enabled: TRUE }\n")).fix_ci.enabled).toBe(true);
      errors(
        "fix_ci: { enabled: yes }\n",
        'fix_ci.enabled: invalid type: string "yes", expected a boolean at line 1 column 20',
      );
      errors(
        "fix_ci: { enabled: on }\n",
        'fix_ci.enabled: invalid type: string "on", expected a boolean at line 1 column 20',
      );
      errors(
        "fix_ci: { enabled: 'true' }\n",
        'fix_ci.enabled: invalid type: string "true", expected a boolean at line 1 column 20',
      );
      errors(
        "fix_ci: { enabled: 1 }\n",
        "fix_ci.enabled: invalid type: integer `1`, expected a boolean at line 1 column 20",
      );
      errors(
        "review: { enabled: yes }\n",
        'review.enabled: invalid type: string "yes", expected a boolean at line 1 column 20',
      );
    });

    it("anIntegerIsAPlainIntegerOnly", () => {
      expect(ok(read("batch_size: 0x10\n")).batch_size).toBe(16);
      expect(ok(read("batch_size: +3\n")).batch_size).toBe(3);
      expect(ok(read("batch_size: 0o7\n")).batch_size).toBe(7);
      expect(ok(read("batch_size: 0b11\n")).batch_size).toBe(3);
      errors(
        "batch_size: '2'\n",
        'batch_size: invalid type: string "2", expected usize at line 1 column 13',
      );
      errors(
        "batch_size: 2.0\n",
        "batch_size: invalid type: floating point `2.0`, expected usize at line 1 column 13",
      );
      errors(
        "batch_size: 1_000\n",
        'batch_size: invalid type: string "1_000", expected usize at line 1 column 13',
      );
      errors(
        "batch_size: 007\n",
        'batch_size: invalid type: string "007", expected usize at line 1 column 13',
      );
      errors(
        "batch_size: -1\n",
        "batch_size: invalid type: integer `-1`, expected usize at line 1 column 13",
      );
      errors(
        "batch_size: true\n",
        "batch_size: invalid type: boolean `true`, expected usize at line 1 column 13",
      );
      errors(
        "batch_size: !!int '3'\n",
        "batch_size: invalid type: integer `3`, expected usize at line 1 column 13",
      );
      errors(
        "version: '1'\n",
        'version: invalid type: string "1", expected u32 at line 1 column 10',
      );
      errors(
        "version: 1.0\n",
        "version: invalid type: floating point `1.0`, expected u32 at line 1 column 10",
      );
    });

    it("aVeryLargeIntegerIsOutOfRange", () => {
      errors(
        "batch_size: 99999999999999999999999\n",
        "batch_size: invalid type: integer `99999999999999999999999` as u128, expected usize at line 1 column 13",
      );
      errors(
        "batch_size: 18446744073709551616\n",
        "batch_size: invalid type: integer `18446744073709551616` as u128, expected usize at line 1 column 13",
      );
      errors(
        "fix_ci: { attempts: 4294967296 }\n",
        "fix_ci.attempts: invalid value: integer `4294967296`, expected u32 at line 1 column 21",
      );
      errors(
        "fix_ci: { attempts: 4294967295 }\n",
        "fix_ci.attempts: 4294967295 is not between 1 and 5; turn it off with enabled: false",
      );
      // A `u64` past 2^53 - 1 reads as that: every batch that large batches the whole queue.
      expect(ok(read("batch_size: 18446744073709551615\n")).batch_size).toBe(
        Number.MAX_SAFE_INTEGER,
      );
    });

    it("aFieldTwiceIsAnError", () => {
      errors("version: 1\nlabel: a\nlabel: b\n", "duplicate field `label`");
      errors("agent: {}\nresolver: {}\n", "duplicate field `agent`");
      errors("resolver: {}\nresolver: {}\n", "duplicate field `agent`");
      // A map's key twice is no field twice: the last wins, as a `BTreeMap` inserts it.
      expect(ok(read("review: {bars: {security: 70, security: 80}}\n")).review.bars).toEqual({
        security: { kind: "from", percent: 80 },
      });
    });

    it("anUnknownFieldIsAnErrorAtEveryLevel", () => {
      errors(
        "x: 1\n",
        "unknown field `x`, expected one of `version`, `label`, `batch_size`, `agent`, `resolver`, `verify`, `fix_ci`, `branches`, `review`",
      );
      errors(
        "agent: { x: 1 }\n",
        "agent: unknown field `x`, expected one of `provider`, `model`, `effort`, `overrides` at line 1 column 10",
      );
      errors(
        "agent: { overrides: { resolve: { model: m } } }\n",
        "agent.overrides: unknown field `resolve`, expected one of `rebase`, `fix`, `review` at line 1 column 23",
      );
      errors(
        "agent: { overrides: { fix: { effort: high } } }\n",
        "agent.overrides.fix: unknown field `effort`, expected `provider` or `model` at line 1 column 30",
      );
      errors(
        "fix_ci: { retries: 1 }\n",
        "fix_ci: unknown field `retries`, expected `enabled` or `attempts` at line 1 column 11",
      );
      errors(
        "review: { level: high }\n",
        "review: unknown field `level`, expected one of `enabled`, `bars`, `require_resolved`, `depth` at line 1 column 11",
      );
      errors(
        "review: { bars: { styling: 80 } }\n",
        "review.bars: unknown variant `styling`, expected one of `security`, `migrations`, `dependencies`, `public_api`, `other` at line 1 column 19",
      );
    });

    it("anchorsAndAliasesResolveButMergeKeysAreFields", () => {
      const s = ok(read("batch_size: &a 2\nlabel: *a\n"));
      expect([s.batch_size, s.label]).toEqual([2, "2"]);
      expect(ok(read("verify: &v [a, b]\nbranches: *v\n")).branches).toEqual(["a", "b"]);
      errors(
        "agent: &b { effort: high }\nfix_ci: { <<: *b }\n",
        "fix_ci: unknown field `<<`, expected `enabled` or `attempts` at line 2 column 11",
      );
      errors(
        "agent:\n  <<: { effort: high }\n",
        "agent: unknown field `<<`, expected one of `provider`, `model`, `effort`, `overrides` at line 2 column 3",
      );
    });

    it("aTabIsWhitespaceOnlyWhereLibyamlSkipsIt", () => {
      expect(ok(read("label:\tq\n")).label).toBe("q");
      expect(ok(read("label: x\t# c\n")).label).toBe("x");
      expect(ok(read("verify: [a,\n\tb]\n")).verify).toEqual(["a", "b"]);
      expect(ok(read("label: 'a\n\tb'\n")).label).toBe("a b");
      errors(
        "\t\n",
        "found character that cannot start any token, while scanning for the next token",
      );
      errors(
        "agent:\n\teffort: high\n",
        "found character that cannot start any token at line 2 column 1, while scanning for the next token",
      );
      errors(
        "verify:\n- \ta\n",
        "found character that cannot start any token at line 2 column 3, while scanning for the next token",
      );
      errors(
        "label: a\n\tbatch_size: 2\n",
        "found a tab character that violates indentation at line 2 column 1, while scanning a plain scalar at line 1 column 8",
      );
      errors(
        "label: x\n\t# c\n",
        "found a tab character that violates indentation at line 2 column 1, while scanning a plain scalar at line 1 column 8",
      );
    });

    it("libyamlReadsContinuationLinesAtAnyIndentation", () => {
      expect(ok(read("verify: [a,\nb]\n")).verify).toEqual(["a", "b"]);
      expect(ok(read("verify: [\na,\nb\n]\n")).verify).toEqual(["a", "b"]);
      expect(ok(read("agent: {effort: high,\nmodel: m}\n")).agent.model).toBe("m");
      expect(ok(read('label: "a\nb"\n')).label).toBe("a b");
      // A position past the lines it reindents is still the file's own.
      errors(
        "verify: [a,\nb]\nbatch_size: x\n",
        'batch_size: invalid type: string "x", expected usize at line 3 column 13',
      );
    });

    it("oneDocumentOnly", () => {
      errors(
        "version: 1\n---\nversion: 1\n",
        "deserializing from YAML containing more than one document is not supported",
      );
      errors(
        "---\n---\n",
        "deserializing from YAML containing more than one document is not supported",
      );
      expect(ok(read("label: x\n...\n...\n")).label).toBe("x");
      errors("...\n", "did not find expected node content, while parsing a block node");
      errors(
        "# c\n...\n",
        "did not find expected node content at line 2 column 1, while parsing a block node",
      );
    });

    it("theFileMustBeAMapping", () => {
      errors("- a list\n", "invalid type: sequence, expected struct RepoConfig");
      errors("42\n", "invalid type: integer `42`, expected struct RepoConfig");
      errors("'s'\n", 'invalid type: string "s", expected struct RepoConfig');
      errors("true\n", "invalid type: boolean `true`, expected struct RepoConfig");
    });

    it("enumsTakeTheirNameOrATag", () => {
      expect(ok(read("agent: {provider: !openai , model: m}\n")).agent.provider).toBe("openai");
      errors(
        "agent: { provider: OpenAI, model: x }\n",
        "agent.provider: unknown variant `OpenAI`, expected one of `anthropic`, `openai`, `openrouter` at line 1 column 20",
      );
      errors(
        "agent: {provider: !foo {}}\n",
        "agent: unknown variant `foo`, expected one of `anthropic`, `openai`, `openrouter` at line 1 column 8",
      );
      errors(
        "review: { depth: Deep }\n",
        "review.depth: unknown variant `Deep`, expected one of `quick`, `standard`, `deep` at line 1 column 18",
      );
    });

    it("barsAreAPercentOrAlwaysAsk", () => {
      errors(
        "review: { bars: { security: 40 } }\n",
        "review.bars: 40 is not a percent from 50 to 100 at line 1 column 17",
      );
      errors(
        "review: { bars: { security: '70' } }\n",
        'review.bars: "70" is not a percent or `always_ask` at line 1 column 17',
      );
      errors(
        "review: { bars: { security: 300 } }\n",
        "review.bars: data did not match any variant of untagged enum BarText at line 1 column 17",
      );
    });

    it("theChecksSayWhatIsWrong", () => {
      errors("version: 2\n", "version 2 is not supported");
      errors(
        "agent: { effort: 1 }\n",
        'agent.effort: "1" is not one of low, medium, high, xhigh, max',
      );
      errors("branches: [' a']\n", 'branches: " a" is not a branch name');
      errors('branches: ["a\\u200b "]\n', 'branches: "a\\u{200b} " is not a branch name');
      errors(
        "agent: { provider: openrouter, model: m }\n",
        "agent.provider: openrouter is not supported yet",
      );
      errors(
        "version: 1\nlabel: ''\n",
        "label must be a GitHub label: not empty, no commas, no outer spaces",
      );
    });
  });

  describe("writesYamlAsSerdeYamlDoes", () => {
    it("everySettingInFieldOrder", () => {
      const s: C.RepoSettings = {
        label: "queue",
        batch_size: 2,
        agent: {
          provider: "openai",
          model: "gpt-6.1-sol",
          effort: "high",
          overrides: {
            rebase: Option.none(),
            fix: Option.some({ provider: "openai", model: "gpt-6-luna" }),
            review: Option.some({ provider: "anthropic", model: "claude-fable-5-1" }),
          },
        },
        verify: ["cargo check", "pnpm test -- --run"],
        fix_ci: { enabled: false, attempts: 4 },
        branches: ["release", "release/2026-10"],
        review: {
          enabled: Option.some(true),
          bars: { security: { kind: "always" }, other: { kind: "from", percent: 70 } },
          require_resolved: Option.some(false),
          depth: Option.some("deep"),
        },
      };
      expect(C.toYaml(s, defaults())).toBe(
        "# MergeLoop reads this file from the default branch. The dashboard opens a PR to change it.\nversion: 1\nlabel: queue\nbatch_size: 2\nagent:\n  provider: openai\n  model: gpt-6.1-sol\n  effort: high\n  overrides:\n    fix:\n      provider: openai\n      model: gpt-6-luna\n    review:\n      provider: anthropic\n      model: claude-fable-5-1\nverify:\n- cargo check\n- pnpm test -- --run\nfix_ci:\n  enabled: false\n  attempts: 4\nbranches:\n- release\n- release/2026-10\nreview:\n  enabled: true\n  bars:\n    security: always_ask\n    other: 70\n  require_resolved: false\n  depth: deep\n",
      );
    });

    it("quotesAStringThatReadsAsAnotherType", () => {
      const s: C.RepoSettings = {
        ...defaults(),
        label: "123",
        verify: ["true", "~", "007", "a: b", "#x", "it's", "multi\nline", "", "é 😀", "x\u0085"],
        branches: ["1.5"],
      };
      expect(C.toYaml(s, defaults())).toBe(
        "# MergeLoop reads this file from the default branch. The dashboard opens a PR to change it.\nversion: 1\nlabel: '123'\nverify:\n- 'true'\n- '~'\n- '007'\n- 'a: b'\n- '#x'\n- it's\n- |-\n  multi\n  line\n- ''\n- é 😀\n- \"x\\N\"\nbranches:\n- '1.5'\n",
      );
    });

    it("anOptOutIsAnEmptyMapping", () => {
      const w: C.RepoSettings = {
        ...defaults(),
        agent: {
          ...defaults().agent,
          overrides: {
            ...C.NO_MODEL_OVERRIDES,
            review: Option.some({ provider: "anthropic", model: "claude-fable-5-1" }),
          },
        },
      };
      expect(C.toYaml(defaults(), w)).toBe(
        "# MergeLoop reads this file from the default branch. The dashboard opens a PR to change it.\nversion: 1\nagent:\n  overrides:\n    review: {}\n",
      );
    });
  });

  describe("jsonAsSerdeJson", () => {
    const full: C.RepoSettings = {
      label: "queue",
      batch_size: 2,
      agent: {
        provider: "openai",
        model: "gpt-6.1-sol",
        effort: "high",
        overrides: {
          rebase: Option.none(),
          fix: Option.some({ provider: "openai", model: "gpt-6-luna" }),
          review: Option.some({ provider: "anthropic", model: "claude-fable-5-1" }),
        },
      },
      verify: ["cargo check", "pnpm test -- --run"],
      fix_ci: { enabled: false, attempts: 4 },
      branches: ["release", "release/2026-10"],
      review: {
        enabled: Option.some(true),
        bars: { security: { kind: "always" }, other: { kind: "from", percent: 70 } },
        require_resolved: Option.some(false),
        depth: Option.some("deep"),
      },
    };

    it("workspaceDefaults", () => {
      const json =
        '{"label":"queue","batch_size":2,"agent":{"provider":"openai","model":"gpt-6.1-sol","effort":"high","overrides":{"fix":{"provider":"openai","model":"gpt-6-luna"},"review":{"provider":"anthropic","model":"claude-fable-5-1"}}},"fix_ci":{"enabled":false,"attempts":4}}';
      const w = C.workspaceFromSettings(full);
      expect(JSON.stringify(Schema.encodeSync(C.WorkspaceDefaults)(w))).toBe(json);
      expect(Schema.decodeUnknownSync(C.WorkspaceDefaults)(JSON.parse(json))).toEqual(w);
      expect(
        JSON.stringify(Schema.encodeSync(C.WorkspaceDefaults)(C.workspaceFromSettings(defaults()))),
      ).toBe(
        '{"label":"mergeloop","batch_size":8,"agent":{"provider":"anthropic","model":"claude-opus-5-5","effort":"medium"},"fix_ci":{"enabled":true,"attempts":3}}',
      );
    });

    it("repoSettings", () => {
      const json =
        '{"label":"queue","batch_size":2,"agent":{"provider":"openai","model":"gpt-6.1-sol","effort":"high","overrides":{"fix":{"provider":"openai","model":"gpt-6-luna"},"review":{"provider":"anthropic","model":"claude-fable-5-1"}}},"verify":["cargo check","pnpm test -- --run"],"fix_ci":{"enabled":false,"attempts":4},"branches":["release","release/2026-10"],"review":{"enabled":true,"bars":{"security":"always_ask","other":70},"require_resolved":false,"depth":"deep"}}';
      expect(JSON.stringify(Schema.encodeSync(C.RepoSettings)(full))).toBe(json);
      expect(Schema.decodeUnknownSync(C.RepoSettings)(JSON.parse(json))).toEqual(full);
      expect(JSON.stringify(Schema.encodeSync(C.RepoSettings)(defaults()))).toBe(
        '{"label":"mergeloop","batch_size":8,"agent":{"provider":"anthropic","model":"claude-opus-5-5","effort":"medium"},"verify":[],"fix_ci":{"enabled":true,"attempts":3}}',
      );
      // Settings stored before a provider, overrides, branches or review existed.
      expect(
        Schema.decodeUnknownSync(C.RepoSettings)(
          JSON.parse(
            '{"label":"mergeloop","batch_size":8,"agent":{"model":"claude-opus-5-5","effort":"medium"},"verify":[],"fix_ci":{"enabled":true,"attempts":3}}',
          ),
        ),
      ).toEqual(defaults());
    });
  });

  it("labelsAndConfigPaths", () => {
    const l = C.labels({ ...defaults(), label: "ship" });
    expect(l).toEqual({ trigger: "ship", priority: "ship:priority", failed: "ship:failed" });
    expect(C.labelSpecs(l).map((s) => s.color)).toEqual(["0e8a16", "d93f0b", "b60205"]);
    expect(C.configPathOf(".mergepatrol/mergepatrol.yml")).toEqual(Option.some("legacy"));
    expect(C.configPathOf(".mergeloop/mergeloop.yml")).toEqual(Option.some("current"));
    expect(C.configPathOf("x")).toEqual(Option.none());
    expect(ok(C.configTextSettings(C.configTextNone(), defaults()))).toEqual(defaults());
  });
});
