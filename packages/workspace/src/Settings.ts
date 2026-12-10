// A workspace's settings: `repo_defaults`, `review_settings` and `build_settings` in Postgres,
// one table here. Ported from `repo_defaults`, `set_repo_defaults` and `inherited` of `Store`,
// `review_settings` and `set_review_settings` of `ReviewStore`, `build_settings` and
// `set_build_settings` of `BuildStore`.
import { RepoConfig, ReviewSettings } from "@mergeloop/core";
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { decodeJson, encodeJson, naturals } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { recordFits } from "./internal.ts";

/** A workspace's build lane settings, as Rust's `BuildSettings`. Never saved: the lane is off. */
export const BuildSettings = Schema.Struct({ enabled: Schema.Boolean });
export type BuildSettings = typeof BuildSettings.Type;

/** Each kind of settings, and the schema its JSON is. */
export const SETTINGS = {
  repo_defaults: RepoConfig.WorkspaceDefaults,
  review: ReviewSettings.ReviewSettings,
  build: BuildSettings,
} as const;

export type SettingsKind = keyof typeof SETTINGS;
export type SettingsOf<K extends SettingsKind> = (typeof SETTINGS)[K]["Type"];

export class Settings extends Context.Service<
  Settings,
  {
    /** `None`: the workspace never saved any, and has the defaults. */
    readonly get: <K extends SettingsKind>(
      installationId: number,
      kind: K,
    ) => Effect.Effect<Option.Option<SettingsOf<K>>, StoreError>;
    readonly set: <K extends SettingsKind>(
      installationId: number,
      kind: K,
      settings: SettingsOf<K>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** What the repos of the workspace inherit: its defaults over the instance's. */
    readonly inherited: (
      installationId: number,
      instance: RepoConfig.RepoSettings,
    ) => Effect.Effect<RepoConfig.RepoSettings, StoreError>;
  }
>()("@mergeloop/workspace/Settings") {
  static readonly layer = Layer.effect(
    Settings,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const get = <K extends SettingsKind>(installationId: number, kind: K) =>
        sql<{ settings: string }>`SELECT settings FROM workspace_settings
          WHERE installation_id = ${installationId} AND kind = ${kind}`.pipe(
          Effect.flatMap((rows) =>
            rows[0] === undefined
              ? Effect.succeedNone
              : Effect.map(
                  decodeJson(
                    SETTINGS[kind] as Schema.Codec<SettingsOf<K>, unknown>,
                    `${kind} settings`,
                  )(rows[0].settings),
                  Option.some,
                ),
          ),
          wrap(`read ${kind} settings`),
        );
      return Settings.of({
        get,
        set: (installationId, kind, settings, now) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, now });
            const json = yield* encodeJson(
              SETTINGS[kind] as Schema.Codec<SettingsOf<typeof kind>, unknown>,
              `${kind} settings`,
            )(settings);
            yield* recordFits("workspace_settings", { kind, settings: json });
            // `build` off: the build lane's ticket clears its builds here, as Rust's
            // `set_build_settings` did; there are no build tables yet.
            yield* sql`INSERT INTO workspace_settings (installation_id, kind, settings, updated_at)
              VALUES (${installationId}, ${kind}, ${json}, ${now})
              ON CONFLICT (installation_id, kind) DO UPDATE SET settings = excluded.settings,
                updated_at = excluded.updated_at`;
          }).pipe(wrap(`save ${kind} settings`)),
        inherited: (installationId, instance) =>
          Effect.map(
            get(installationId, "repo_defaults"),
            Option.match({
              onNone: () => instance,
              onSome: (defaults) => RepoConfig.workspaceOver(defaults, instance),
            }),
          ),
      });
    }),
  );
}
