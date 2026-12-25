#!/bin/sh
# Regenerates the fixtures: the inputs from `inputs.ts` and `replies.ts`, then what the Rust's own
# prompt functions render of them (`crates/resolver/src/fixtures.rs`) and what its `parse_review`
# reads (`crates/mergepatrol/src/job/fixtures.rs`), and what its readers make of the files a job
# hands back (`crates/executor/tests/handed_fixtures.rs`). Run it after a change to either, or to the
# inputs. Cargo's build goes to $CARGO_TARGET_DIR, by default /tmp.
#
# The recorded agent runs in agent/ are made by agent/record-claude.ts and record-codex.ts, with the pinned CLI on
# PATH and a local fake of the API (no provider is called); this script then reads them again.
set -eu
cd "$(dirname "$0")"
node inputs.ts > prompts.inputs.jsonl
node replies.ts > replies.inputs.jsonl
node handed.ts > handed.inputs.jsonl
node git/repos.ts
(cd ../../../.. && CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/job-prompts/target}" \
  MERGELOOP_WRITE_FIXTURES=1 cargo test -q --offline --locked -p mergepatrol-resolver -p mergepatrol -p mergepatrol-git fixtures -- --include-ignored && \
  MERGELOOP_WRITE_FIXTURES=1 cargo test -q --offline --locked -p mergepatrol-executor --test handed_fixtures)
