// The commits MergeLoop made for its own branches: what tells a branch MergeLoop pushed from one
// that merely looks like it. A repo route records a commit here, for its repo and branch, before it
// pushes it, so even a request cut right after the push knows the branch it left as its own. A
// branch is MergeLoop's only at a head recorded for that very branch of that very repo: a commit
// GitHub signed for the App but MergeLoop never made for it (a person's squash-merge of one of its
// PRs, or its own commit of another branch pushed onto this one) is not.
//
// Keyed by the installation, the repo's name as GitHub compares it (ASCII case folded) and the
// branch. A repo renamed since keeps its old rows under its old name: its branch reads as no one's
// until MergeLoop pushes to it again, refused once in between. At most `KEPT` rows a branch: the
// oldest go as a new one comes, and a head older than that is no longer known as MergeLoop's.
import type { RepoName } from "@mergeloop/core";
import { Str } from "@mergeloop/core";
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { naturals } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { recordFits } from "./internal.ts";

/** The most commits kept a branch: one a proposal, so ample for any head still there. */
export const KEPT = 50;

const repoKey = (repo: RepoName) => Str.asciiLowercase(repo.toString());

export class Pushes extends Context.Service<
  Pushes,
  {
    /** MergeLoop is about to push `sha` to `branch` of `repo`: one batch, the oldest past `KEPT` gone. */
    readonly record: (
      installationId: number,
      repo: RepoName,
      branch: string,
      sha: string,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** Whether MergeLoop recorded `sha` for `branch` of `repo`. One read. */
    readonly made: (
      installationId: number,
      repo: RepoName,
      branch: string,
      sha: string,
    ) => Effect.Effect<boolean, StoreError>;
  }
>()("@mergeloop/workspace/Pushes") {
  static readonly layer = Layer.effect(
    Pushes,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;
      return Pushes.of({
        record: (installationId, repo, branch, sha, now) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, now });
            const key = repoKey(repo);
            yield* recordFits("pushed_commits", { repo: key, branch, sha });
            yield* batch.run([
              sql`INSERT INTO pushed_commits (installation_id, repo, branch, sha, at)
                VALUES (${installationId}, ${key}, ${branch}, ${sha}, ${now})
                ON CONFLICT (installation_id, repo, branch, sha) DO UPDATE SET at = excluded.at`,
              sql`DELETE FROM pushed_commits
                WHERE installation_id = ${installationId} AND repo = ${key} AND branch = ${branch}
                  AND sha NOT IN (SELECT sha FROM pushed_commits
                    WHERE installation_id = ${installationId} AND repo = ${key}
                      AND branch = ${branch}
                    ORDER BY at DESC, sha LIMIT ${KEPT})`,
            ]);
          }).pipe(wrap("record a pushed commit")),
        made: (installationId, repo, branch, sha) =>
          sql<{ n: number }>`SELECT COUNT(*) AS n FROM pushed_commits
            WHERE installation_id = ${installationId} AND repo = ${repoKey(repo)}
              AND branch = ${branch} AND sha = ${sha}`.pipe(
            Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
            wrap("read a pushed commit"),
          ),
      });
    }),
  );
}
