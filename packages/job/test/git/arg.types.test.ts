// The runner takes only what `arg.ts` makes: a value from elsewhere handed to git without a guard
// does not typecheck. Each `@ts-expect-error` below fails the typecheck if its line ever compiles.
import { describe, expect, it } from "@effect/vitest";
import { fixed, operand, option } from "../../src/git/arg.ts";
import * as Ops from "../../src/git/git.ts";
import * as Git from "../../src/git/run.ts";

describe("what git may be given, by its type", () => {
  it("refuses a string from elsewhere, and a template with one in it", () => {
    const fromSpec: string = "--mirror";
    const cwd = "/nowhere";
    const typed = () => [
      // @ts-expect-error a plain string is not an argument git may be given
      Git.run({ cwd, args: [fromSpec] }),
      // @ts-expect-error a string from elsewhere is not a literal
      fixed(fromSpec),
      // @ts-expect-error nor is a template with one in it
      fixed(`refs/heads/${fromSpec}`),
      // @ts-expect-error an option's flag is the code's own
      option(fromSpec, "value"),
      Git.run({ cwd, args: [...fixed("remote", "add", "origin"), operand("https://x")] }),
      // @ts-expect-error a fetch takes only what `refspec` made
      Ops.fetch(cwd, [operand("refs/heads/main")]),
      Ops.fetch(cwd, [Ops.refspec("refs/heads/main", "refs/x")]),
    ];
    expect(typeof typed).toBe("function");
  });
});
