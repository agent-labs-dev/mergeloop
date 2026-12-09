// No secret leaves: every route, as every caller, over a store that holds every secret these
// routes can store or read, and every answer (status line aside: body, headers, cookies,
// redirects) and every log line searched for each.
import { describe, it } from "@effect/vitest";
import { apiKeySecret, CHATGPT_LOGIN, GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect } from "vitest";
import { CLIENT_SECRET, app as hostedApp } from "../../auth/test/support.ts";
import { TOKENS } from "./routes.ts";
import { appJson, LOGIN, SECRETS } from "./support.ts";
import { type Step, walkIn } from "./walk.ts";

const SETUP_TOKEN = "PLANTED0setup0token0of0the0deploy0f6";
const SELF_HOSTED_SECRET = "cs_PLANTED0self0hosted0secret0g7";
/** A line of the App's private key, which only a leak would show. */
const PEM_LINE = Redacted.value(hostedApp.pem).split("\n")[1] ?? "";

/** Every planted value, by what it is. */
const PLANTED: Record<string, string> = {
  ...SECRETS,
  appClientSecret: CLIENT_SECRET,
  selfHostedClientSecret: SELF_HOSTED_SECRET,
  appKey: PEM_LINE,
  setupToken: SETUP_TOKEN,
  userSession: TOKENS.user,
  otherSession: TOKENS.other,
  setupSession: TOKENS.setup,
  mcpSession: TOKENS.mcp,
  githubToken: TOKENS.token,
  userGitHubToken: `ghu_${TOKENS.user}`,
};

/** The secrets a workspace keeps, stored before each request. */
const stored = Effect.gen(function* () {
  const vault = yield* Vault;
  const scope = Scope.installation(1);
  yield* vault.set(scope, apiKeySecret("anthropic"), SECRETS.anthropicKey);
  yield* vault.set(scope, apiKeySecret("openai"), SECRETS.openaiKey);
  yield* vault.setWithHint(scope, CHATGPT_LOGIN, LOGIN.json, LOGIN.hint);
});

const leaks = (steps: ReadonlyArray<Step>, logs: ReadonlyArray<string>) => {
  const found: Array<string> = [];
  for (const { route, kind, answer } of steps) {
    const shown = [answer.text, JSON.stringify(answer.headers), ...answer.cookies].join("\n");
    for (const [name, value] of Object.entries(PLANTED)) {
      if (shown.includes(value)) found.push(`${route.group}.${route.endpoint} as ${kind}: ${name}`);
    }
  }
  for (const [name, value] of Object.entries(PLANTED)) {
    if (logs.some((l) => l.includes(value))) found.push(`a log line: ${name}`);
  }
  return found;
};

describe("no secret leaves", () => {
  it.effect("with the hosted App", () =>
    Effect.gen(function* () {
      const { steps, logs } = yield* walkIn({}, stored);
      expect(PEM_LINE.length).toBeGreaterThan(40);
      expect(logs.length).toBeGreaterThan(0);
      expect(leaks(steps, logs)).toEqual([]);
    }),
  );

  it.effect("self-hosted, the App in the vault, setup unlocked by its token", () =>
    Effect.gen(function* () {
      const app = { ...hostedApp, clientSecret: Redacted.make(SELF_HOSTED_SECRET) };
      const { steps, logs } = yield* walkIn(
        { hostedApp: false, setupToken: SETUP_TOKEN },
        Effect.andThen(
          stored,
          Effect.flatMap(Vault, (v) => v.set(Scope.instance, GITHUB_APP, appJson(app))),
        ),
      );
      expect(leaks(steps, logs)).toEqual([]);
    }),
  );

  it.effect("the sweep finds a secret where one is shown", () =>
    Effect.gen(function* () {
      const { steps } = yield* walkIn({}, stored);
      const shown = steps.map((s) =>
        s.route.endpoint === "settings" && s.kind === "user"
          ? { ...s, answer: { ...s.answer, text: s.answer.text + SECRETS.openaiKey } }
          : s,
      );
      expect(leaks(shown, [`a line with ${SECRETS.deviceId}`])).toEqual([
        "settings.settings as user: openaiKey",
        "a log line: deviceId",
      ]);
    }),
  );
});
