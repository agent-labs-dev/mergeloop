// A webhook while a step waits on GitHub, at every call of the run (`support/crashSafety.ts`); the
// normal run takes every fifth (`crashSafetyCases.test.ts`).
import { it } from "@effect/vitest";
import { webhookWhileWaiting } from "../support/crashSafety.ts";

it.effect("aWebhookWhileAStepWaitsOnGitHubIsNotLostAtAnyCall", () => webhookWhileWaiting(1));
