// Not in the Rust suite: the GraphQL texts are the Rust's, byte for byte, read from its source.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Q from "../src/graphql/queries.ts";

const crate = join(import.meta.dirname, "..", "..", "..", "crates", "github", "src");
const repoRs = readFileSync(join(crate, "repo.rs"), "utf8");
const codeownersRs = readFileSync(join(crate, "codeowners.rs"), "utf8");

const match = (text: string, re: RegExp): string => {
  const m = re.exec(text);
  if (m?.[1] === undefined) throw new Error(`no match for ${re}`);
  return m[1];
};

describe("queries", () => {
  it("theQueriesAreTheRusts", () => {
    const summary = match(repoRs, /macro_rules! summary_fields \{\n\s*\(\) => \{\n\s*"([^"]*)"/);
    const prTail = match(repoRs, /summary_fields!\(\),\n\s*"([^"]*)"/);
    // Differs from the Rust on purpose: the PR's label events follow its fields.
    expect(Q.PR_FIELDS).toBe(summary + prTail + Q.LABEL_EVENTS_FIELDS);
    const owners = match(codeownersRs, /FIELDS: &str = "((?:[^"\\]|\\.)*)";/).replaceAll(
      '\\"',
      '"',
    );
    expect(Q.CODE_OWNERS_FIELDS).toBe(owners);
    // Each `format!` literal, formatted.
    const literals = [...repoRs.matchAll(/"(query\([^"]*)"/g)].map(([, q = ""]) =>
      q
        .replaceAll("{code_owners}", Q.CODE_OWNERS_FIELDS)
        .replaceAll("{PR_FIELDS}", Q.PR_FIELDS)
        .replaceAll("{{", "{")
        .replaceAll("}}", "}"),
    );
    for (const [name, query] of Object.entries({
      SNAPSHOT: Q.SNAPSHOT,
      PULL_REQUEST_NODE: Q.PULL_REQUEST_NODE,
      // Differs from the Rust on purpose: the standing reviews, on the single-PR read alone.
      PULL_REQUEST: Q.PULL_REQUEST.replace(
        `{ ${Q.PR_FIELDS} ${Q.STANDING_REVIEWS} }`,
        `{ ${Q.PR_FIELDS} }`,
      ),
      UNRESOLVED_THREADS: Q.UNRESOLVED_THREADS,
      COMMIT_MESSAGES: Q.COMMIT_MESSAGES,
    })) {
      expect(literals, name).toContain(query);
    }
    expect(Q.STANDING_REVIEWS).toBe(
      "standingReviews: latestOpinionatedReviews(last: 20, writersOnly: true) { nodes { state author { __typename login } commit { oid } } }",
    );
    expect(Q.SNAPSHOT_FAILED).toBe(Q.SNAPSHOT.replace("labels: [$label]", "labels: [$failed]"));
    // `config_file_query` in `files.rs`, as it formats.
    expect(Q.CONFIG_FILE).toBe(
      'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {\n          defaultBranchRef { name target { oid ... on Commit { c0: file(path: ".mergeloop/mergeloop.yml") { object { ... on Blob { text } } } c1: file(path: ".mergepatrol/mergepatrol.yml") { object { ... on Blob { text } } } } } } } }',
    );
  });
});
