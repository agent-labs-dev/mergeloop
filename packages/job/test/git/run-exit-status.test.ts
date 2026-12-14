// An ordinary git usage error is an exit status, even above 128.
import { tmpdir } from "node:os";
import { describe, expect, it } from "@effect/vitest";
import { fixed } from "../../src/git/arg.ts";
import * as Git from "../../src/git/run.ts";

describe("git exit statuses above 128", () => {
  const args = fixed("--mergeloop-invalid-option");

  it("returns git's usage status when the exit is an answer", async () => {
    await expect(Git.run({ cwd: tmpdir(), args, exitIsAnswer: true })).resolves.toMatchObject({
      code: 129,
    });
  });

  it("keeps git's usage status in an exit failure", async () => {
    await expect(Git.run({ cwd: tmpdir(), args })).rejects.toMatchObject({
      reason: "exit",
      code: 129,
    });
  });
});
