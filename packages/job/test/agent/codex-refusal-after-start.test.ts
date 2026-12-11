import { expect, it } from "@effect/vitest";
import * as Codex from "../../src/agent/codex.ts";

it("a provider refusal after a command starts is a failure even before the command completes", () => {
  // Codex 0.172.0, through resolve against fake-openai.ts, emitted this sequence for
  // exec_command({ cmd: "touch worked; sleep 25", yield_time_ms: 1000 }) followed by
  // a usage_limit_reached response. The file was written, but no item.completed was emitted.
  const message = "You’ve hit your usage limit. Try again later.";
  const r = Codex.run();
  for (const event of [
    { type: "turn.started" },
    {
      type: "item.started",
      item: {
        id: "item_0",
        type: "command_execution",
        command: "/bin/bash -lc 'touch worked; sleep 25'",
        aggregated_output: "",
        exit_code: null,
        status: "in_progress",
      },
    },
    { type: "error", message },
    { type: "turn.failed", error: { message } },
  ]) {
    r.on(event, 10);
  }
  expect(
    r.end({ _tag: "Exited", status: "exit status: 1", stderr: "" }, "gpt-6.1-sol").outcome,
  ).toEqual({ _tag: "Failed", why: `codex: ${message}` });
});
