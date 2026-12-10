// The App webhook's deliveries, read and sent again as the App itself: `HookDelivery`,
// `hook_deliveries` and `redeliver` in `crates/github/src/app.rs`.
//
// Worst case, in HTTP requests: `deliveries` reads at most `MAX_DELIVERY_PAGES` pages; each page
// is one request when GitHub answers, and up to 30 when it is retried 5 times on a 5xx, each
// through 5 redirects. A caller bounds it with `countRequests`. `redeliver` is sent once, never
// retried, as a repeat makes another delivery: one request, and one more a redirect hop on
// GitHub's API, up to 6; a redirect of it off GitHub's API is refused.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { App } from "../auth/Tokens.ts";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "../errors.ts";
import { nextLink } from "../http/rateLimit.ts";
import { API, githubRequest, isSuccess, jsonOf, sendText } from "../http/transport.ts";
import type * as J from "../wire/json.ts";

/**
 * One delivery of the App's webhook: GitHub keeps one per attempt, a redelivery under the same
 * `guid`.
 */
export interface HookDelivery {
  readonly id: number;
  readonly guid: string;
  /** The response's. 0 for none, as when the request timed out. */
  readonly statusCode: number;
  readonly event: string;
}

/** GitHub's answer took it: a 2xx. */
export const delivered = (d: HookDelivery): boolean => d.statusCode >= 200 && d.statusCode < 300;

interface HookDeliveryWire {
  readonly id: number;
  readonly guid: string;
  readonly status_code: number;
  readonly event: string;
}

/** As serde reads it: the four fields, each required; the rest of GitHub's ignored. */
const HookDeliveryWire: Schema.Codec<HookDeliveryWire, HookDeliveryWire> = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  guid: Schema.String,
  status_code: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
  event: Schema.String,
});

const decodePage = Schema.decodeUnknownOption(Schema.Array(HookDeliveryWire));

/** The most pages one listing reads, as the Rust: GitHub keeps three days, a hiccup's few pages. */
export const MAX_DELIVERY_PAGES = 10;

const FIRST = "/app/hook/deliveries?per_page=100";
const PAGES = "/app/hook/deliveries?";

/** A listing of deliveries: those newer than `after`, and whether it got down to it. */
export interface Listing {
  /** Newer than `after`, newest first. */
  readonly deliveries: ReadonlyArray<HookDelivery>;
  /** It met `after`, or GitHub's last page: nothing between is left unread. */
  readonly reached: boolean;
  /** When not reached, the page to go on from: a path on GitHub's API. */
  readonly next: Option.Option<string>;
}

export class Hooks extends Context.Service<
  Hooks,
  {
    /**
     * The webhook's deliveries newer than `after`, newest first, from the newest page or from
     * page `from` (a `next` an earlier listing gave). Without `after`, one page. Stops at the page
     * that reaches `after`, at an empty page, at the last, or after `MAX_DELIVERY_PAGES`: then it
     * says where to go on from. A next page off GitHub's API or already read, or a `from` that is
     * no page of deliveries, fails the call: the App's JWT goes nowhere else, and nothing loops.
     */
    readonly deliveries: (
      after: Option.Option<number>,
      from?: string,
    ) => Effect.Effect<Listing, GitHubError>;
    /** Has GitHub send delivery `id` again. Sent once: GitHub's 404 is the delivery gone. */
    readonly redeliver: (id: number) => Effect.Effect<void, GitHubError>;
  }
>()("@mergeloop/github/Hooks") {
  static readonly layer: Layer.Layer<Hooks, never, App | HttpClient.HttpClient> = Layer.effect(
    Hooks,
    Effect.gen(function* () {
      const app = yield* App;
      const client = yield* HttpClient.HttpClient;

      const page = (path: string) =>
        Effect.gen(function* () {
          const what = `GET ${path.split("?")[0]}`;
          const sent = yield* sendText(
            client,
            what,
            Effect.map(app.jwt, (t) => githubRequest("GET", path, t)),
          ).pipe(Effect.flatMap((s) => jsonOf(what, s)));
          if (!isSuccess(sent.status)) {
            return yield* new GitHubFailed({ reason: `${what}: ${sent.status}` });
          }
          const rows = decodePage(sent.body as J.Json);
          if (Option.isNone(rows)) {
            return yield* new GitHubFailed({ reason: `${what}: not a list of deliveries` });
          }
          const link = sent.headers.link;
          return {
            rows: rows.value.map(
              (r): HookDelivery => ({
                id: r.id,
                guid: r.guid,
                statusCode: r.status_code,
                event: r.event,
              }),
            ),
            next: link === undefined ? undefined : nextLink(link),
          };
        });

      /** The path of a next page on GitHub's API, or why it is refused. */
      const onApi = (url: string): string | GitHubFailed => {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return new GitHubFailed({
            reason: "GET /app/hook/deliveries: a next page that is no URL",
          });
        }
        return parsed.origin === new URL(API).origin
          ? `${parsed.pathname}${parsed.search}`
          : new GitHubFailed({ reason: "GET /app/hook/deliveries: a next page off GitHub's API" });
      };

      return Hooks.of({
        deliveries: (after, from) =>
          Effect.gen(function* () {
            const start = from ?? FIRST;
            if (!start.startsWith(PAGES)) {
              return yield* new GitHubFailed({
                reason: "GET /app/hook/deliveries: a page to go on from that is none of its",
              });
            }
            const all: Array<HookDelivery> = [];
            const seen = new Set<string>([start]);
            let path = start;
            for (let n = 0; n < MAX_DELIVERY_PAGES; n++) {
              const { rows, next } = yield* page(path);
              const reached =
                rows.length === 0 ||
                Option.match(after, {
                  onNone: () => true,
                  onSome: (a) => rows.some((d) => d.id <= a),
                });
              for (const d of rows) {
                if (Option.isNone(after) || d.id > after.value) all.push(d);
              }
              if (reached || next === undefined) {
                return { deliveries: all, reached: true, next: Option.none() };
              }
              const to = onApi(next);
              if (to instanceof GitHubFailed) return yield* to;
              if (seen.has(to) || !to.startsWith(PAGES)) {
                return yield* new GitHubFailed({
                  reason: "GET /app/hook/deliveries: a next page already read, or none of its",
                });
              }
              seen.add(to);
              path = to;
            }
            return { deliveries: all, reached: false, next: Option.some(path) };
          }),
        redeliver: (id) =>
          Effect.gen(function* () {
            const path = `/app/hook/deliveries/${id}/attempts`;
            const what = "POST /app/hook/deliveries/{id}/attempts";
            const sent = yield* sendText(
              client,
              what,
              Effect.map(app.jwt, (t) => githubRequest("POST", path, t)),
              { retries: false },
            );
            if (sent.status === 404) {
              return yield* new GitHubNotFound({ what: `webhook delivery ${id}` });
            }
            if (!isSuccess(sent.status)) {
              return yield* new GitHubFailed({
                reason: `redeliver webhook delivery ${id}: ${sent.status}`,
              });
            }
          }),
      });
    }),
  );
}
