// The checks a job's agent runs: the repo's verify commands, or, for a repo that sets none, the
// commands its own CI runs for a pull request. `Verify` of `crates/resolver/src/lib.rs`.

export type Verify =
  | { readonly _tag: "None" }
  /** From the repo's config file: a resolution or a fix must pass them. */
  | { readonly _tag: "Configured"; readonly commands: ReadonlyArray<string> }
  /** From the repo's CI, because its config sets no verify commands. */
  | { readonly _tag: "Ci"; readonly commands: ReadonlyArray<string> };

/** The commands as a prompt lists them, one `- \`command\`` a line. */
export const listed = (verify: Verify): string =>
  verify._tag === "None" ? "" : verify.commands.map((c) => `- \`${c}\``).join("\n");
