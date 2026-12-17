// What the workspace services share: D1's limits, and the conversions SQLite needs where
// Postgres did the work. Internal.

import { Metered } from "@mergeloop/core";
import { StoreError } from "@mergeloop/store/errors";
import { utf8Bytes } from "@mergeloop/store/internal";
import * as Effect from "effect/Effect";

/**
 * D1's "Maximum string, BLOB or table row size": 2,000,000 bytes
 * (developers.cloudflare.com/d1/platform/limits, read 2026-12-08). `@mergeloop/workspace/probe`
 * measures it.
 */
export const MAX_VALUE_BYTES = 2_000_000;

/** A column bounded only by the whole record: every write of its table writes it. */
export const REST = Number.POSITIVE_INFINITY;

/**
 * Each table's columns, and the most UTF-8 (or BLOB) bytes each may hold: integers and reals are
 * 0, counted in the record's overhead. A write that leaves a column as it is relies on its cap,
 * so the caps of a table's bounded columns, with its overhead, leave room within
 * `MAX_VALUE_BYTES` for what its `REST` columns hold. A test holds the caps to the DDL.
 */
export const TABLES = {
  workspaces: {
    installation_id: 0,
    account: 1024,
    account_type: 64,
    avatar_url: 2048,
    updated_at: 0,
  },
  repos: {
    installation_id: 0,
    repo_id: 0,
    name: 1024,
    gone_at: 0,
    enabled: 0,
    has_config: 0,
    config_error: 16 * 1024,
    private: 0,
    agent: 16 * 1024,
    gone_with_installation: 0,
  },
  repo_moves: { token: 64, repo_id: 0, name: 1024 },
  workspace_settings: { installation_id: 0, kind: 32, settings: REST, updated_at: 0 },
  sessions: {
    token_hash: 128,
    kind: 8,
    login: 256,
    avatar_url: 2048,
    installations: 256 * 1024,
    expires_at: 0,
    checked_at: 0,
    checking_until: 0,
    github_nonce: 64,
    github_ciphertext: 64 * 1024,
    user_id: 0,
  },
  login_codes: {
    code_hash: 128,
    token_hash: 128,
    challenge: 256,
    token_nonce: 64,
    token_ciphertext: 4096,
    expires_at: 0,
  },
  sign_ins: { state_hash: 128, expires_at: 0 },
  consents: {
    request_hash: 128,
    browser_hash: 128,
    token_hash: 128,
    token_nonce: 64,
    token_ciphertext: 4096,
    client: 64 * 1024,
    login: 256,
    expires_at: 0,
  },
  secrets: {
    scope: 64,
    name: 1024,
    nonce: 64,
    ciphertext: REST,
    hint: 1024,
    key_id: 128,
    updated_at: 0,
  },
  billing: {
    installation_id: 0,
    stripe_customer: 256,
    stripe_subscription: 256,
    stripe_item: 256,
    status: 64,
    quantity: 0,
    trial_end: 0,
  },
  seats: { installation_id: 0, login: 256, added_at: 0 },
  fair_use: { installation_id: 0, kind: 8, at: 0, key: 200 },
  redeliveries: {
    guid: 256,
    delivery_id: 0,
    tries: 0,
    given_up: 0,
    updated_at: 0,
    attempted_at: 0,
  },
  redelivery_cursor: { id: 0, last: 0 },
  redelivery_runs: { id: 0, holder: 64, held_until: 0 },
  redelivery_guard: { token: 64, held: 0 },
  pushed_commits: { installation_id: 0, repo: 256, branch: 256, sha: 64, at: 0 },
  stripe_customers: { installation_id: 0, customer: 256 },
  seat_sync_runs: { id: 0, holder: 64, held_until: 0, after: 0 },
  reread_asks: { installation: 0, repository: 0, gen: 0, due_at: 0, tries: 0 },
  reread_runs: { id: 0, holder: 64, held_until: 0 },
  reread_scan: { id: 0, next_page: 0 },
  reread_listing: { token: 64, repo_id: 0, name: 1024, private: 0, has_config: 0 },
  reread_app: { id: 0, app_id: 0 },
  installation_states: {
    installation_id: 0,
    suspended_at: 0,
    gone_at: 0,
  },
  reread_guard: { token: 64, held: 0 },
  events: {
    id: 0,
    installation_id: 0,
    repo_id: 0,
    seq: 0,
    pr: 0,
    at: 0,
    kind: 64,
    message: 16 * 1024,
    task: 16,
    done: 0,
    turns: 0,
    cost_usd: 0,
    model: 256,
    effort: 64,
  },
  exits: {
    id: 0,
    installation_id: 0,
    repo_id: 0,
    seq: 0,
    trunk: 1024,
    pr: 0,
    outcome: 64,
    detail: 16 * 1024,
    summary: REST,
    author_login: 256,
    enqueued_at: 0,
    duration_secs: 0,
    steps: 4096,
    head: 256,
    at: 0,
  },
  exit_steps: {
    installation_id: 0,
    repo_id: 0,
    seq: 0,
    step: 16,
    secs: 0,
    at: 0,
    author_login: 256,
  },
  lane_views: {
    installation_id: 0,
    repo_id: 0,
    trunk: 1024,
    header: REST,
    version: 0,
    writer: 64,
    at: 0,
  },
  lane_entries: {
    installation_id: 0,
    repo_id: 0,
    trunk: 1024,
    position: 0,
    version: 0,
    entry: REST,
  },
  runs: {
    id: 0,
    installation_id: 0,
    repo_id: 0,
    job_key: 512,
    attempt: 0,
    pr: 0,
    at: 0,
    task: 16,
    model: Metered.MODEL_MAX,
    effort: 64,
    unit: 8,
    amount: 0,
    input: 0,
    cache_read: 0,
    cache_write: 0,
    cache_write_long: 0,
    output: 0,
    refusals: 0,
    responses: 0,
    cut: 0,
    shown_runs: 0,
    shown_failed: 0,
    shown_turns: 0,
  },
  review_facts: {
    installation_id: 0,
    repo_id: 0,
    review_id: 0,
    number: 0,
    status: 16,
    answered: 0,
    waited_secs: 0,
    findings: REST,
    answers: REST,
    created_at: 0,
    version: 0,
  },
} as const;

export type Table = keyof typeof TABLES;
export type Column<T extends Table> = keyof (typeof TABLES)[T] & string;

/** What a record holds besides its text and BLOBs: as `@mergeloop/store`'s `rowOverhead`. */
export const rowOverhead = (table: Table): number => 9 + 17 * Object.keys(TABLES[table]).length;

const bytesOfValue = (v: unknown): number =>
  typeof v === "string" ? utf8Bytes(v) : v instanceof Uint8Array ? v.length : 0;

/**
 * The one check of a write's size, before it runs: each column written within its cap, and the
 * whole record within `MAX_VALUE_BYTES`, counting what it writes and, for the columns it leaves as
 * they are, their caps. Fails with the table, the column and the bytes.
 */
export const recordFits = <T extends Table>(
  table: T,
  written: Partial<Record<Column<T>, unknown>>,
): Effect.Effect<void, StoreError> => {
  const caps = TABLES[table] as Record<string, number>;
  let bytes = rowOverhead(table);
  for (const [column, cap] of Object.entries(caps)) {
    if (column in written) {
      const b = bytesOfValue((written as Record<string, unknown>)[column]);
      if (b > cap) {
        return Effect.fail(
          new StoreError({
            message: `a ${table}.${column} of ${b} bytes passes its ${cap}-byte cap`,
            table,
            bytes: b,
          }),
        );
      }
      bytes += b;
    } else if (cap === REST) {
      return Effect.die(new Error(`a ${table} write must set ${column}`));
    } else {
      bytes += cap;
    }
  }
  return bytes > MAX_VALUE_BYTES
    ? Effect.fail(
        new StoreError({
          message: `a ${table} row of ${bytes} bytes passes the ${MAX_VALUE_BYTES}-byte limit`,
          table,
          bytes,
        }),
      )
    : Effect.void;
};

/**
 * A BLOB column as bytes: `node:sqlite` reads a `Uint8Array`, D1 an array of numbers
 * (developers.cloudflare.com/d1/worker-api/return-object, type conversion).
 */
export const bytesOf = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as ReadonlyArray<number>);
  throw new Error(`not a BLOB: ${typeof value}`);
};

/** Splits `items` into runs whose JSON stays under `maxBytes`; one larger item runs alone. */
export const chunksOf = <A>(
  items: ReadonlyArray<A>,
  bytesOfItem: (item: A) => number,
  maxBytes: number,
): Array<Array<A>> => {
  const out: Array<Array<A>> = [];
  let run: Array<A> = [];
  let bytes = 2;
  for (const item of items) {
    const b = bytesOfItem(item) + 1;
    if (run.length > 0 && bytes + b > maxBytes) {
      out.push(run);
      run = [];
      bytes = 2;
    }
    run.push(item);
    bytes += b;
  }
  if (run.length > 0) out.push(run);
  return out;
};

/**
 * How many bytes of JSON one statement binds as a list or a run of rows: half the value limit, so
 * a value with its brackets and separators never reaches it.
 */
export const LIST_BYTES = MAX_VALUE_BYTES / 2;

/** `items` as the one JSON parameter a statement expands with `json_each`, refused past `LIST_BYTES`. */
export const boundedList = (
  what: string,
  items: ReadonlyArray<unknown>,
): Effect.Effect<string, StoreError> => {
  const json = JSON.stringify(items);
  const bytes = utf8Bytes(json);
  return bytes > LIST_BYTES
    ? Effect.fail(
        new StoreError({
          message: `a list of ${what} of ${bytes} bytes passes the ${LIST_BYTES}-byte bound`,
          bytes,
        }),
      )
    : Effect.succeed(json);
};

/** What a cut text ends with. */
export const CUT_MARKER = "…[cut]";

/** `s` cut to at most `max` UTF-8 bytes, ending with `CUT_MARKER` when cut, never mid-character. */
export const cutText = (s: string, max: number): string => {
  if (utf8Bytes(s) <= max) return s;
  const room = max - utf8Bytes(CUT_MARKER);
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const b = utf8Bytes(ch);
    if (bytes + b > room) break;
    bytes += b;
    end += ch.length;
  }
  return `${s.slice(0, end)}${CUT_MARKER}`;
};
