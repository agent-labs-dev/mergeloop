// The second door: a delivery that says an installation, or a repository of it, may have changed
// asks for it to be read again from GitHub. It never writes the workspace's records itself.
//
// A delivery is at least once and in no order, so what its payload says may be past: a push
// replayed after the repository moved to another installation, a rename older than the last.
// Written as the present, it would revive, move or rename what GitHub has since changed. So the
// rule the Rust states for the queue ("a lost delivery costs time, not state") holds for the
// records too: the delivery asks, and only a read of GitHub, verified, writes. A later ticket
// implements this port durably, with the periodic scan's code run at once for the one repository
// or installation.
//
// A set, not a log: asking twice is asking once, so a replayed or reordered delivery asks the
// same, and nothing it carries is lost by a read: what a read finds is the present.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** What to read again. */
export type Reread =
  /** All of the installation: whether it is there, suspended, and which repositories it has. */
  | { readonly kind: "installation"; readonly installationId: number }
  /** One repository of the installation: its name, whether it is still there, its config file. */
  | { readonly kind: "repository"; readonly installationId: number; readonly repoId: number };

const Id = Schema.Int.check(Schema.isGreaterThan(0));

export const RereadSchema: Schema.Codec<Reread, Reread> = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("installation"), installationId: Id }),
  Schema.Struct({ kind: Schema.Literal("repository"), installationId: Id, repoId: Id }),
]);

/** The key a request is one of a set by. */
export const rereadKey = (r: Reread): string =>
  r.kind === "installation" ? `${r.installationId}` : `${r.installationId}/${r.repoId}`;

/** The request was not taken: whatever keeps them is unreachable, or failed. */
export class RereadUnavailable extends Schema.TaggedError<RereadUnavailable>()(
  "RereadUnavailable",
  { reason: Schema.String },
) {}

export class Rereads extends Context.Service<
  Rereads,
  {
    /**
     * Asks for each of `requests` to be read again. Succeeds once they are kept durably; asking
     * for one already asked for changes nothing.
     */
    readonly ask: (requests: ReadonlyArray<Reread>) => Effect.Effect<void, RereadUnavailable>;
  }
>()("@mergeloop/webhooks/Rereads") {}

/** How the recording rereads answer. */
export type RereadsBehaviour = "take" | "fail" | "hang";

/** Rereads for tests: the set asked for, each call's requests, and an answer to set. */
export const recordingRereads = () => {
  const asked = new Set<string>();
  const calls: Array<ReadonlyArray<Reread>> = [];
  const state = { behaviour: "take" as RereadsBehaviour };
  const decode = Schema.decodeUnknownSync(Schema.Array(RereadSchema));
  const layer = Layer.succeed(
    Rereads,
    Rereads.of({
      ask: (requests) => {
        calls.push(requests);
        switch (state.behaviour) {
          case "fail":
            return Effect.fail(new RereadUnavailable({ reason: "the store is away" }));
          case "hang":
            return Effect.never;
          case "take":
            return Effect.sync(() => {
              for (const r of decode(requests)) asked.add(rereadKey(r));
            });
        }
      },
    }),
  );
  return {
    layer,
    asked,
    calls,
    set: (behaviour: RereadsBehaviour) => {
      state.behaviour = behaviour;
    },
  };
};
