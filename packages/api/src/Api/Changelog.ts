// MergeLoop's newest changelog entries: `crates/web/src/changelog.rs`.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import { group, tool } from "../Agent.ts";

export type ChangelogKind = "new" | "improved" | "fixed";
export const ChangelogKind: Schema.Codec<ChangelogKind> = Schema.Literals([
  "new",
  "improved",
  "fixed",
]);

export interface ChangelogEntryView {
  readonly slug: string;
  readonly title: string;
  readonly kind: ChangelogKind;
}
export const ChangelogEntryView: Schema.Codec<ChangelogEntryView> = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  kind: ChangelogKind,
});

export class ChangelogGroup extends group(
  "changelog",
  tool(
    HttpApiEndpoint.get("latest", "/api/changelog", {
      success: Schema.Array(ChangelogEntryView),
    }),
    {
      name: "get_changelog",
      effect: "reads",
      description:
        "MergeLoop's newest changelog entries, newest first: what changed for its users, each as a slug, a title, and new, improved or fixed. Each entry's page is /changelog/<slug>.",
    },
  ),
) {}
